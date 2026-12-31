/**
 * CWS payment gateway session + countertop transaction orchestration.
 */

import {
  CwsClient,
  commandBlock,
  isCommandCompleted,
  newRequestId,
  sleep
} from "./cwsClient.mjs";

function formatAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error("amount must be a positive number");
  }
  return n.toFixed(2);
}

function hostMoney(amount, currency = "USD") {
  return {
    value: Math.round(Number(formatAmount(amount)) * 100),
    currencyCode: currency
  };
}

function dollarsFromHostMoney(money) {
  if (money == null || money === "") return null;
  if (typeof money === "number") return Number.isFinite(money) ? money : null;
  if (typeof money === "string") {
    const parsed = Number(money);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const value = Number(money.value);
  if (!Number.isFinite(value)) return null;
  return Number.isInteger(value) ? value / 100 : value;
}

/** Elavon vendor id. It does not change, and openPaymentGateway must always send it. */
export const ELAVON_VENDOR_ID = "sc945069";

/** CSDK accepts only these strings. "Y" is ignored and the host records false. */
const PARTIAL_APPROVAL_ALLOWED = "true";

function signatureWasCaptured(txData) {
  const bitmap = txData.signatureBitmap;
  if (!bitmap) return false;
  if (typeof bitmap === "string") return bitmap.trim().length > 0;
  return Boolean(bitmap.data);
}

function readConvergeCredentials() {
  return {
    merchantId:
      process.env.CONVERGE_SSL_MERCHANT_ID ||
      process.env.CONVERGE_SSL_ACCOUNT_ID ||
      "",
    userId: process.env.CONVERGE_SSL_USER_ID || "",
    pin: process.env.CONVERGE_SSL_PIN || "",
    vendorId: ELAVON_VENDOR_ID,
    app: process.env.CWS_GATEWAY_APP || "VMM",
    email: process.env.CWS_GATEWAY_EMAIL || "",
    vendorAppName: process.env.CWS_VENDOR_APP_NAME || "Southwest",
    vendorAppVersion: process.env.CWS_VENDOR_APP_VERSION || "1",
    paymentGatewayEnvironment: process.env.CWS_PAYMENT_GATEWAY_ENVIRONMENT || "DEMO"
  };
}

function gatewayResult(response) {
  return commandBlock(response)?.openPaymentGatewayData?.result || null;
}

function paymentGatewayIdFrom(response) {
  const block = commandBlock(response);
  return (
    block?.openPaymentGatewayData?.paymentGatewayId ||
    block?.paymentGatewayId ||
    response?.data?.paymentGatewayId ||
    null
  );
}

function transactionDataFrom(response) {
  return commandBlock(response)?.paymentTransactionData || null;
}

function normalizeTransactionResult(txData, requestedAmount = null) {
  if (!txData) {
    return {
      status: "unknown",
      approved: false,
      message: "No transaction data in CWS response"
    };
  }

  const result = String(txData.result || txData.status || "").toUpperCase();
  let balanceDue = dollarsFromHostMoney(txData.balanceDue);
  const fullApproval = result === "APPROVED" || result === "SUCCESS";
  const authorizedAmount = dollarsFromHostMoney(
    txData.amountAuthorized || txData.amount || txData.transAmount
  );
  const requested =
    requestedAmount != null && Number.isFinite(Number(requestedAmount))
      ? Number(Number(requestedAmount).toFixed(2))
      : null;
  const authorizedLessThanRequested =
    fullApproval &&
    requested != null &&
    authorizedAmount != null &&
    authorizedAmount > 0 &&
    authorizedAmount + 0.005 < requested;
  if ((balanceDue == null || balanceDue <= 0) && authorizedLessThanRequested) {
    balanceDue = Number((requested - authorizedAmount).toFixed(2));
  }
  const partial =
    result === "PARTIALLY_APPROVED" ||
    result === "PARTIAL_APPROVAL" ||
    (fullApproval && balanceDue != null && balanceDue > 0) ||
    authorizedLessThanRequested;
  const approved = fullApproval || partial;
  const errors = Array.isArray(txData.errors) ? txData.errors.filter(Boolean) : [];

  return {
    status: result.toLowerCase() || "unknown",
    approved,
    partial,
    balanceDue,
    message: partial
      ? `Partial approval. Card charged ${authorizedAmount}. Balance due ${balanceDue ?? "unknown"}. Collect the rest another way.`
      : (!approved && errors.length ? errors.join("; ") : null) ||
        txData.responseMessage ||
        txData.resultMessage ||
        txData.result ||
        txData.message ||
        result,
    errors,
    transactionId:
      txData.transactionId ||
      txData.id ||
      txData.transId ||
      txData.ssl_txn_id ||
      txData.referenceNumber ||
      null,
    authCode: txData.authCode || txData.authorizationCode || null,
    amount: txData.amount || txData.transAmount || null,
    authorizedAmount,
    cardBrand: txData.cardBrand || txData.cardScheme || txData.cardType || null,
    cardType: txData.cardType || null,
    last4: txData.maskedPan || txData.last4 || null,
    cardEntryType: txData.cardEntryType || null,
    isFallback: txData.isFallback === true || txData.isFallback === "true",
    cvm: txData.iccCvmr || null,
    emvAid: txData.iccAid || null,
    emvAppName: txData.iccAppName ? String(txData.iccAppName).trim() : null,
    signatureCaptured: signatureWasCaptured(txData),
    cardholderName:
      [txData.firstName, txData.lastName].filter(Boolean).join(" ") || null,
    raw: txData
  };
}

const FAILURE_RULES = [
  {
    match: /backend in progress/i,
    code: "CWS_BUSY",
    hint: "Elavon is still finishing the previous transaction. Wait 30 seconds, then try once."
  },
  {
    match: /notpermitted|invalidtransactionforaccount|not permitted/i,
    code: "CWS_NOT_PERMITTED",
    hint: "This demo user is not allowed to void or refund. Ask the processor to enable VOID and REFUND for apiuser676469. Same-day sales need VOID; a settled sale needs a linked refund instead."
  },
  {
    match: /transactioncanceled|transactioncancelled/i,
    code: "CWS_CANCELLED",
    hint: "Cancelled on the reader or by the POS. Nothing was charged."
  },
  {
    match: /invalidtrackdata|carddatainvalid|track data/i,
    code: "CWS_CARD_READ_ERROR",
    hint: "The reader could not read the card. Try the same card once more, then move on."
  },
  {
    match: /not in progress/i,
    code: "CWS_NOTHING_RUNNING",
    hint: "There is no transaction running on the reader."
  }
];

function classifyFailure(tx, fallbackCode) {
  if (tx.status === "declined") {
    return { code: "PAX_DECLINED", hint: "The host declined this card. That can be the expected result for a test card." };
  }
  const text = [...(tx.errors || []), tx.raw?.resultMessage, tx.message]
    .filter(Boolean)
    .join(" | ");
  const rule = FAILURE_RULES.find((r) => r.match.test(text));
  return rule ? { code: rule.code, hint: rule.hint } : { code: fallbackCode, hint: null };
}

function transactionError(tx, fallbackCode, defaultMessage) {
  const { code, hint } = classifyFailure(tx, fallbackCode);
  const err = new Error(tx.message || defaultMessage);
  err.code = code;
  err.hint = hint;
  err.paxResult = tx.raw;
  return err;
}

function chanIdFrom(response) {
  return commandBlock(response)?.chanId || response?.data?.chanId || null;
}

function pickEmvApplication(list) {
  const mode = String(process.env.CWS_EMV_APP_SELECTION || "first").toLowerCase();
  if (mode === "manual" || !Array.isArray(list) || list.length === 0) return null;
  if (mode === "debit") {
    return list.find((app) => /debit/i.test(String(app.name || ""))) || list[0];
  }
  return list[0];
}

function summarizeSearchTransaction(t) {
  return {
    id: t.id || null,
    transactionType: t.transactionType || null,
    resultMessage: t.resultMessage || null,
    date: t.date || null,
    amount: dollarsFromHostMoney(t.amount),
    amountRefunded: dollarsFromHostMoney(t.amountRefunded),
    voidable: t.voidable || null,
    cardScheme: t.cardScheme || null,
    cardType: t.cardType || null,
    cardEntryType: t.cardEntryType || null,
    maskedPan: t.maskedPan || null,
    authCode: t.authCode || null,
    emvAid: t.iccAid || null,
    cvm: t.iccCvmr || null
  };
}

function resolveTerminalType() {
  return String(process.env.PAYMENT_TERMINAL_TYPE || "ingenico").toLowerCase();
}

export class CwsPaymentService {
  constructor(options = {}) {
    this.client = options.client || new CwsClient(options);
    this.credentials = options.credentials || readConvergeCredentials();
    this.terminalType = options.terminalType || resolveTerminalType();
    this.terminalModel =
      options.terminalModel || process.env.PAYMENT_TERMINAL_MODEL || "";
    this.terminalSerial =
      options.terminalSerial || process.env.PAYMENT_TERMINAL_SERIAL || "";
    this.terminalIp = options.terminalIp || process.env.PAX_TERMINAL_IP || "";
    this.terminalPort =
      options.terminalPort || process.env.PAX_TERMINAL_PORT || "10009";
    // IP-based reader config is for network terminals (legacy PAX path only).
    this.autoConfigureReader =
      this.terminalType === "pax" &&
      String(process.env.CWS_AUTO_CONFIGURE_READER || "true").toLowerCase() !==
        "false";
    this.paymentGatewayId = null;
    this.gatewayError = null;
    this.activeChanId = null;
    this.activeLabel = null;
    this.pendingInput = null;
    this.lastTransaction = null;
    this.history = [];
    this.readerConfigured = false;
  }

  recordResult(kind, tx, extra = {}) {
    const entry = {
      at: new Date().toISOString(),
      kind,
      approved: Boolean(tx?.approved),
      status: tx?.status || null,
      code: extra.code || null,
      message: tx?.message || null,
      transactionId: tx?.transactionId || null,
      authCode: tx?.authCode || null,
      cardBrand: tx?.cardBrand || null,
      cardType: tx?.cardType || null,
      cardEntryType: tx?.cardEntryType || null,
      isFallback: Boolean(tx?.isFallback),
      cvm: tx?.cvm || null,
      emvAid: tx?.emvAid || null,
      last4: tx?.last4 || null,
      ...extra
    };
    this.history.push(entry);
    if (this.history.length > 100) this.history.shift();
    return entry;
  }

  vendorIdConfigured() {
    return Boolean(ELAVON_VENDOR_ID);
  }

  convergeConfigured() {
    const { merchantId, userId, pin } = this.credentials;
    return Boolean(merchantId && userId && pin);
  }

  async ping() {
    const response = await this.client.sendUntilComplete(
      this.client.buildCommand({
        method: "getEnvironmentInfo",
        targetType: "api",
        requestId: newRequestId("env")
      }),
      { timeoutMs: 15000 }
    );
    return {
      ok: true,
      cws: response?.data?.cwsInfo || null,
      convergeConnect: response?.data?.conconInfo || null,
      completed: isCommandCompleted(response)
    };
  }

  async getCardReaderInfo() {
    const response = await this.client.sendUntilComplete(
      this.client.buildCommand({
        method: "getCardReaderInfo",
        targetType: "api",
        requestId: newRequestId("reader-info")
      }),
      { timeoutMs: 15000 }
    );
    return response?.data?.cardReaderInfo || null;
  }

  async openPaymentGateway(force = false) {
    if (this.paymentGatewayId && !force) {
      return { paymentGatewayId: this.paymentGatewayId, reused: true };
    }

    if (!this.convergeConfigured()) {
      const err = new Error(
        "Converge credentials missing (CONVERGE_SSL_MERCHANT_ID, CONVERGE_SSL_USER_ID, CONVERGE_SSL_PIN)"
      );
      err.code = "CWS_CONVERGE_CREDENTIALS_MISSING";
      throw err;
    }

    const {
      merchantId,
      userId,
      pin,
      app,
      email,
      vendorAppName,
      vendorAppVersion,
      paymentGatewayEnvironment
    } = this.credentials;
    const parameters = {
      app,
      merchantId,
      userId,
      pin,
      vendorId: ELAVON_VENDOR_ID,
      vendorAppName,
      vendorAppVersion,
      paymentGatewayEnvironment,
      partialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED,
      isPartialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED
    };
    if (email) parameters.email = email;
    const response = await this.client.sendUntilComplete(
      this.client.buildCommand({
        method: "openPaymentGateway",
        targetType: "paymentGatewayConverge",
        requestId: newRequestId("open-gw"),
        parameters
      })
    );

    const result = gatewayResult(response);
    if (result && /error/i.test(String(result))) {
      this.gatewayError = result;
      const err = new Error(`CWS openPaymentGateway failed: ${result}`);
      err.code = "CWS_GATEWAY_OPEN_FAILED";
      err.cwsResponse = response;
      throw err;
    }

    const paymentGatewayId = paymentGatewayIdFrom(response);
    if (!paymentGatewayId) {
      const err = new Error("CWS openPaymentGateway did not return paymentGatewayId");
      err.code = "CWS_GATEWAY_OPEN_FAILED";
      err.cwsResponse = response;
      throw err;
    }

    this.paymentGatewayId = paymentGatewayId;
    this.gatewayError = null;
    return { paymentGatewayId, reused: false, response };
  }

  async ensureGateway() {
    if (this.paymentGatewayId) return this.paymentGatewayId;
    const opened = await this.openPaymentGateway();
    return opened.paymentGatewayId;
  }

  async configureCardReaderIfNeeded() {
    if (this.terminalType === "ingenico") {
      const existing = await this.getCardReaderInfo();
      if (existing) {
        this.readerConfigured = true;
        return {
          skipped: true,
          reason: "Ingenico USB — reader detected by CWS",
          reader: existing
        };
      }
      return {
        skipped: true,
        reason:
          "Ingenico USB — connect terminal and refresh devices in ConvergeConnect"
      };
    }

    if (!this.autoConfigureReader || !this.terminalIp) {
      return { skipped: true, reason: "auto configure disabled or no terminal IP" };
    }

    const existing = await this.getCardReaderInfo();
    if (existing) {
      this.readerConfigured = true;
      return { skipped: true, reason: "reader already detected", reader: existing };
    }

    const requestId = newRequestId("reader-config");
    const response = await this.client.sendUntilComplete(
      this.client.buildCommand({
        method: "startCardReaderConfiguration",
        targetType: "cardReader",
        requestId,
        parameters: {
          connectionType: "IP",
          ipAddress: this.terminalIp,
          port: String(this.terminalPort)
        }
      }),
      { timeoutMs: 60000 }
    );

    this.readerConfigured = isCommandCompleted(response);
    return { configured: this.readerConfigured, response };
  }

  async searchCardReaders() {
    const requestId = newRequestId("reader-search");
    await this.client.send(
      this.client.buildCommand({
        method: "startCardReadersSearch",
        targetType: "cardReader",
        requestId
      })
    );

    const deadline = Date.now() + 60000;
    let last = null;
    while (Date.now() < deadline) {
      last = await this.client.send(
        this.client.buildCommand({
          method: "getCardReadersSearchStatus",
          targetType: "cardReader",
          requestId: newRequestId("reader-search-status")
        })
      );
      if (isCommandCompleted(last)) break;
      await sleep(this.client.pollIntervalMs);
    }
    return last;
  }

  busyError() {
    const err = new Error(
      `A ${this.activeLabel || "transaction"} is already running on the reader`
    );
    err.code = "CWS_BUSY";
    err.hint = "Finish it on the reader or call POST /payment/cancel, then try again.";
    return err;
  }

  /**
   * Sends one transaction command, then polls getPaymentTransactionStatus by
   * chanId. The start command must never be re-sent: CWS treats a repeat as a
   * second transaction and answers "BackEnd in progress".
   */
  async runGatewayTransaction({ label, method = "startPaymentTransaction", parameters }) {
    if (this.activeChanId) throw this.busyError();

    this.activeLabel = label;
    this.pendingInput = null;
    let chanId = null;
    try {
      const startResponse = await this.client.send(
        this.client.buildCommand({
          method,
          targetType: "paymentGatewayConverge",
          requestId: newRequestId(label),
          parameters
        })
      );
      chanId = chanIdFrom(startResponse);
      if (isCommandCompleted(startResponse)) {
        return { response: startResponse, chanId };
      }
      if (!chanId) {
        const err = new Error(`CWS did not return a chanId for ${label}`);
        err.code = "CWS_NO_CHANNEL";
        err.cwsResponse = startResponse;
        throw err;
      }
      this.activeChanId = chanId;
      const response = await this.pollUntilComplete({
        paymentGatewayId: parameters.paymentGatewayId,
        chanId,
        label
      });
      return { response, chanId };
    } finally {
      this.activeChanId = null;
      this.activeLabel = null;
      this.pendingInput = null;
    }
  }

  async pollUntilComplete({ paymentGatewayId, chanId, label }) {
    const timeoutMs = this.client.transactionTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const answered = new Set();
    let last = null;

    while (Date.now() < deadline) {
      await sleep(this.client.pollIntervalMs);
      last = await this.client.send(
        this.client.buildCommand({
          method: "getPaymentTransactionStatus",
          targetType: "paymentGatewayConverge",
          requestId: newRequestId(`${label}-status`),
          parameters: { paymentGatewayId, chanId }
        })
      );
      if (isCommandCompleted(last)) return last;

      const block = commandBlock(last);
      const required = Array.isArray(block?.requiredInformation)
        ? block.requiredInformation
        : [];
      if (required.length === 0) {
        this.pendingInput = null;
        continue;
      }

      this.pendingInput = {
        chanId,
        label,
        requiredInformation: required,
        emvApplicationSelectionList: block.emvApplicationSelectionList || null,
        since: this.pendingInput?.since || new Date().toISOString()
      };

      if (
        required.includes("EmvApplicationSelectionRequired") &&
        !answered.has("EmvApplicationIdSelected")
      ) {
        const app = pickEmvApplication(block.emvApplicationSelectionList);
        if (app?.aid) {
          answered.add("EmvApplicationIdSelected");
          this.pendingInput.autoSelectedApplication = app;
          await this.continueTransaction(
            { EmvApplicationIdSelected: app.aid },
            { paymentGatewayId, chanId }
          );
        }
      }

      if (
        required.some((item) => /partial/i.test(String(item))) &&
        !answered.has("partialApprovalAllowed")
      ) {
        answered.add("partialApprovalAllowed");
        await this.continueTransaction(
          {
            partialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED,
            isPartialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED
          },
          { paymentGatewayId, chanId }
        );
      }
    }

    try {
      await this.client.send(
        this.client.buildCommand({
          method: "cancelPaymentTransaction",
          targetType: "paymentGatewayConverge",
          requestId: newRequestId(`${label}-timeout-cancel`),
          parameters: { paymentGatewayId, chanId }
        })
      );
    } catch {
      /* the timeout error below is the useful one */
    }
    const err = new Error(`${label} did not finish within ${timeoutMs} ms`);
    err.code = "CWS_TIMEOUT";
    err.hint = this.pendingInput
      ? `CWS was waiting for: ${this.pendingInput.requiredInformation.join(", ")}`
      : "The reader did not finish in time. A cancel was sent.";
    err.cwsResponse = last;
    throw err;
  }

  async continueTransaction(fields, { paymentGatewayId, chanId } = {}) {
    const targetChan = chanId || this.activeChanId;
    if (!targetChan) {
      const err = new Error("No transaction is waiting for input");
      err.code = "CWS_NOTHING_RUNNING";
      throw err;
    }
    return this.client.send(
      this.client.buildCommand({
        method: "continuePaymentTransaction",
        targetType: "paymentGatewayConverge",
        requestId: newRequestId("continue"),
        parameters: {
          ...fields,
          paymentGatewayId: paymentGatewayId || (await this.ensureGateway()),
          chanId: targetChan
        }
      })
    );
  }

  async runSale({ amount, currency = "USD", orderId }) {
    if (this.activeChanId) throw this.busyError();
    const paymentGatewayId = await this.ensureGateway();
    await this.configureCardReaderIfNeeded();

    const invoiceNumber = orderId || newRequestId("sale");
    const parameters = {
      paymentGatewayId,
      transactionType: "SALE",
      tenderType: "CARD",
      baseTransactionAmount: hostMoney(amount, currency),
      invoiceNumber,
      partialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED,
      isPartialApprovalAllowed: PARTIAL_APPROVAL_ALLOWED
    };

    const { response, chanId } = await this.runGatewayTransaction({
      label: "sale",
      parameters
    });

    const tx = normalizeTransactionResult(transactionDataFrom(response), amount);
    const payload = {
      success: tx.approved,
      status: tx.status,
      approved: tx.approved,
      message: tx.message,
      transactionId: tx.transactionId,
      authCode: tx.authCode,
      amount: Number(amount),
      authorizedAmount: tx.authorizedAmount,
      partial: Boolean(tx.partial),
      balanceDue: tx.balanceDue ?? null,
      currency,
      orderId: orderId || null,
      cardBrand: tx.cardBrand,
      cardType: tx.cardType,
      last4: tx.last4,
      cardEntryType: tx.cardEntryType,
      isFallback: tx.isFallback,
      cvm: tx.cvm,
      emvAid: tx.emvAid,
      emvAppName: tx.emvAppName,
      signatureCaptured: tx.signatureCaptured,
      cardholderName: tx.cardholderName,
      chanId,
      paymentGatewayId,
      paxResult: tx.raw,
      cws: response
    };

    this.lastTransaction = payload;

    if (!tx.approved) {
      const err = transactionError(tx, "CWS_TRANSACTION_FAILED", "Payment declined");
      err.response = payload;
      this.recordResult("SALE", tx, {
        code: err.code,
        orderId: payload.orderId,
        amount: payload.amount,
        authorizedAmount: payload.authorizedAmount,
        partial: payload.partial,
        balanceDue: payload.balanceDue
      });
      throw err;
    }

    this.recordResult("SALE", tx, {
      orderId: payload.orderId,
      amount: payload.amount,
      authorizedAmount: payload.authorizedAmount,
      partial: payload.partial,
      balanceDue: payload.balanceDue
    });
    return payload;
  }

  async cancelCurrent() {
    const chanId = this.activeChanId;
    if (!chanId) {
      return {
        success: true,
        cancelled: false,
        message: "No transaction is running on the reader"
      };
    }

    const paymentGatewayId = await this.ensureGateway();
    const response = await this.client.send(
      this.client.buildCommand({
        method: "cancelPaymentTransaction",
        targetType: "paymentGatewayConverge",
        requestId: newRequestId("cancel"),
        parameters: { paymentGatewayId, chanId }
      })
    );

    return {
      success: true,
      cancelled: true,
      chanId,
      message:
        "Cancel sent. The running sale returns ECLTransactionCanceled when the reader stops.",
      cws: response
    };
  }

  async voidTransaction({ ref_num, amount, currency = "USD" }) {
    if (this.activeChanId) throw this.busyError();
    const paymentGatewayId = await this.ensureGateway();
    const parameters = {
      paymentGatewayId,
      transactionType: "VOID",
      tenderType: "CARD",
      originalTransId: ref_num
    };
    if (amount != null && amount !== "") {
      parameters.baseTransactionAmount = hostMoney(amount, currency);
    }

    const { response, chanId } = await this.runGatewayTransaction({
      label: "void",
      parameters
    });

    const tx = normalizeTransactionResult(transactionDataFrom(response));
    if (!tx.approved) {
      const err = transactionError(tx, "CWS_VOID_FAILED", "Void failed");
      this.recordResult("VOID", tx, { code: err.code, originalTransId: ref_num });
      throw err;
    }
    this.recordResult("VOID", tx, { originalTransId: ref_num });
    return { success: true, ...tx, originalTransId: ref_num, chanId, cws: response };
  }

  /**
   * With ref_num: LINKED_REFUND of a settled sale (no card needed).
   * Without ref_num: STANDALONE_REFUND, the reader prompts for a card.
   */
  async refundTransaction({ amount, ref_num, currency = "USD", cardType, method }) {
    if (this.activeChanId) throw this.busyError();
    const paymentGatewayId = await this.ensureGateway();
    const parameters = {
      paymentGatewayId,
      tenderType: "CARD",
      baseTransactionAmount: hostMoney(amount, currency)
    };

    let cwsMethod = "startPaymentTransaction";
    let kind;
    if (ref_num) {
      kind = "LINKED_REFUND";
      parameters.originalTransId = ref_num;
      // Elavon's linked-refund example requires cardType. CREDIT is the B2 default.
      parameters.cardType = String(cardType || "CREDIT").toUpperCase();
      const linkedMethod =
        method || process.env.CWS_LINKED_REFUND_METHOD || "startPaymentTransaction";
      if (linkedMethod === "linkedRefund") {
        cwsMethod = "linkedRefund";
      } else {
        parameters.transactionType = "LINKED_REFUND";
      }
    } else {
      kind = "STANDALONE_REFUND";
      parameters.transactionType = "STANDALONE_REFUND";
    }

    const { response, chanId } = await this.runGatewayTransaction({
      label: kind === "LINKED_REFUND" ? "linked-refund" : "standalone-refund",
      method: cwsMethod,
      parameters
    });

    const tx = normalizeTransactionResult(transactionDataFrom(response));
    const extra = { originalTransId: ref_num || null, amount: Number(amount), cwsMethod };
    if (!tx.approved) {
      const err = transactionError(tx, "CWS_REFUND_FAILED", "Refund failed");
      this.recordResult(kind, tx, { ...extra, code: err.code });
      throw err;
    }
    this.recordResult(kind, tx, extra);
    return {
      success: true,
      refundType: kind,
      ...tx,
      originalTransId: ref_num || null,
      chanId,
      cws: response
    };
  }

  async searchTransactions({ last4, beginDate, endDate, transId, utcDate }) {
    const paymentGatewayId = await this.ensureGateway();
    const parameters = { paymentGatewayId };
    if (last4) parameters.last4CC = String(last4);
    if (beginDate) parameters.beginDate = String(beginDate);
    if (endDate) parameters.endDate = String(endDate);
    if (transId) parameters.transId = String(transId);
    if (utcDate) parameters.utcDate = String(utcDate);

    const response = await this.client.sendUntilComplete(
      this.client.buildCommand({
        method: "searchPaymentTransaction",
        targetType: "paymentGatewayConverge",
        requestId: newRequestId("search"),
        parameters
      }),
      { timeoutMs: 60000 }
    );
    const results = commandBlock(response)?.transactionSearchResults || {};
    const transactions = Array.isArray(results.transactions)
      ? results.transactions.map(summarizeSearchTransaction)
      : [];
    return {
      success: true,
      count: transactions.length,
      status: results.status || null,
      messages: results.messages || [],
      transactions
    };
  }

  async resetReader() {
    const requestId = newRequestId("reader-reset");
    const response = await this.client.send(
      this.client.buildCommand({
        method: "startResetOnCardReader",
        targetType: "cardReader",
        requestId
      })
    );
    if (isCommandCompleted(response)) return { success: true, cws: response };

    const status = await this.client.pollCardReaderStatus({
      requestId: newRequestId("reader-reset-status"),
      chanId: chanIdFrom(response)
    });
    return { success: true, cws: status };
  }

  async getBridgeStatus() {
    let cws = null;
    let reader = null;
    let cwsError = null;

    try {
      cws = await this.ping();
    } catch (err) {
      cwsError = err.message;
    }

    if (cws?.ok) {
      try {
        reader = await this.getCardReaderInfo();
      } catch (err) {
        reader = null;
        cwsError = cwsError || `reader lookup failed: ${err.message}`;
      }
    }

    const cwsReachable = Boolean(cws?.ok);
    const readerDetected = Boolean(reader);
    const credentialsOk = this.convergeConfigured() && this.vendorIdConfigured();
    const gatewayReady = Boolean(this.paymentGatewayId);
    const ready = cwsReachable && readerDetected && credentialsOk;

    let message;
    if (!cwsReachable) {
      message = `CWS unreachable (${cwsError || "ping failed"}). Install Commerce Web Services and confirm https://localhost:9790`;
    } else if (!this.convergeConfigured()) {
      message =
        "Set CONVERGE_SSL_MERCHANT_ID, CONVERGE_SSL_USER_ID, and CONVERGE_SSL_PIN, then restart the bridge";
    } else if (!readerDetected) {
      message =
        "CWS is up but no card reader is detected. Connect the Ingenico USB terminal and Refresh Devices in ConvergeConnect";
    } else if (gatewayReady) {
      message = "CWS bridge ready — payment gateway open";
    } else {
      message = "CWS reachable with reader detected — gateway opens on first sale";
    }

    return {
      success: true,
      status: this.activeChanId ? "busy" : "idle",
      active_transaction: this.activeLabel,
      active_chan_id: this.activeChanId,
      pending_input: this.pendingInput,
      ready,
      bridge_online: true,
      sdk_integrated: true,
      mode: "cws",
      configured: this.convergeConfigured(),
      credentials_configured: credentialsOk,
      vendor_id_configured: this.vendorIdConfigured(),
      converge_configured: this.convergeConfigured(),
      gateway_open: gatewayReady,
      gateway_ready: gatewayReady,
      payment_gateway_id: this.paymentGatewayId,
      gateway_error: this.gatewayError,
      cws_reachable: cwsReachable,
      cws_error: cwsError,
      reader_detected: readerDetected,
      card_reader: reader,
      terminal_type: this.terminalType,
      terminal_model: this.terminalModel || null,
      terminal_serial: this.terminalSerial || null,
      terminal_connection: this.terminalType === "ingenico" ? "usb" : "network",
      terminal_ip: this.terminalType === "pax" ? this.terminalIp || null : null,
      converge_merchant_id: this.credentials.merchantId || null,
      message
    };
  }
}
