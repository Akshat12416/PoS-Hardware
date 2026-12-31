import { test } from "node:test";
import assert from "node:assert/strict";
import { CwsClient } from "../pax-bridge/cwsClient.mjs";
import { CwsPaymentService, ELAVON_VENDOR_ID } from "../pax-bridge/cwsPayment.mjs";

const GATEWAY = "gw-test";

function pending(chanId, extra = {}) {
  return { data: { paymentGatewayCommand: { completed: false, chanId, eventQueue: [], ...extra } } };
}

function done(chanId, paymentTransactionData) {
  return {
    data: { paymentGatewayCommand: { completed: true, chanId, eventQueue: [], paymentTransactionData } }
  };
}

function makeService(responder) {
  const client = new CwsClient({ pollIntervalMs: 1, transactionTimeoutMs: 2000 });
  const sent = [];
  client.send = async (command) => {
    sent.push(command);
    return responder(command, sent);
  };
  const service = new CwsPaymentService({
    client,
    terminalType: "ingenico",
    credentials: { merchantId: "m", userId: "u", pin: "p", vendorId: "v" }
  });
  service.paymentGatewayId = GATEWAY;
  return { service, sent };
}

function startCommands(sent) {
  return sent.filter((c) => c.method !== "getPaymentTransactionStatus");
}

test("openPaymentGateway always sends vendor id sc945069 and allows partial approval", async () => {
  const { service, sent } = makeService(() => ({
    data: {
      paymentGatewayCommand: {
        completed: true,
        openPaymentGatewayData: {
          result: "SUCCESS",
          paymentGatewayId: "gw-opened"
        }
      }
    }
  }));
  service.paymentGatewayId = null;
  service.credentials = {
    ...service.credentials,
    vendorId: "",
    merchantId: "0037291",
    userId: "apiuser",
    pin: "pin"
  };

  const opened = await service.openPaymentGateway();

  assert.equal(opened.paymentGatewayId, "gw-opened");
  assert.equal(sent[0].method, "openPaymentGateway");
  assert.equal(sent[0].parameters.vendorId, ELAVON_VENDOR_ID);
  assert.equal(sent[0].parameters.vendorId, "sc945069");
  assert.equal(sent[0].parameters.partialApprovalAllowed, "true");
  assert.equal(sent[0].parameters.isPartialApprovalAllowed, "true");
});

test("sale sends partialApprovalAllowed true and accepts a partial amount", async () => {
  const { service, sent } = makeService((cmd) => {
    if (cmd.method === "startPaymentTransaction") return pending("chan-partial");
    return done("chan-partial", {
      result: "PARTIALLY_APPROVED",
      approved: "yes",
      id: "SALE-PART",
      authCode: "999",
      amount: { value: 900, currencyCode: "USD" },
      balanceDue: { value: 100, currencyCode: "USD" }
    });
  });

  const sale = await service.runSale({ amount: 10, orderId: "ORDER-PART" });
  const start = startCommands(sent).find((c) => c.method === "startPaymentTransaction");

  assert.equal(start.parameters.partialApprovalAllowed, "true");
  assert.equal(start.parameters.isPartialApprovalAllowed, "true");
  assert.equal(sale.success, true);
  assert.equal(sale.approved, true);
  assert.equal(sale.partial, true);
  assert.equal(sale.amount, 10);
  assert.equal(sale.authorizedAmount, 9);
  assert.equal(sale.balanceDue, 1);
  assert.equal(sale.transactionId, "SALE-PART");
});

test("sale treats APPROVED with amountAuthorized below requested as partial even without balanceDue", async () => {
  const { service } = makeService((cmd) => {
    if (cmd.method === "startPaymentTransaction") return pending("chan-part-no-bal");
    return done("chan-part-no-bal", {
      result: "APPROVED",
      id: "SALE-PART-2",
      authCode: "777",
      amountAuthorized: { value: 7, currencyCode: "USD" }
    });
  });

  const sale = await service.runSale({ amount: 24.14, orderId: "RET-010" });

  assert.equal(sale.success, true);
  assert.equal(sale.approved, true);
  assert.equal(sale.partial, true);
  assert.equal(sale.amount, 24.14);
  assert.equal(sale.authorizedAmount, 0.07);
  assert.equal(sale.balanceDue, 24.07);
  assert.equal(sale.transactionId, "SALE-PART-2");
});

test("void sends one VOID start, then polls by chanId", async () => {
  const { service, sent } = makeService((cmd) => {
    if (cmd.method === "startPaymentTransaction") return pending("chan-void");
    return done("chan-void", { result: "APPROVED", id: "VOID-1", transactionType: "VOID" });
  });

  const result = await service.voidTransaction({ ref_num: "SALE-1" });

  assert.equal(result.success, true);
  assert.equal(result.transactionId, "VOID-1");
  const starts = startCommands(sent);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].parameters, {
    paymentGatewayId: GATEWAY,
    transactionType: "VOID",
    tenderType: "CARD",
    originalTransId: "SALE-1"
  });
  const poll = sent.find((c) => c.method === "getPaymentTransactionStatus");
  assert.deepEqual(poll.parameters, { paymentGatewayId: GATEWAY, chanId: "chan-void" });
  assert.equal(service.activeChanId, null);
});

test("linked refund is a single LINKED_REFUND start with the amount in cents", async () => {
  const { service, sent } = makeService((cmd) => {
    if (cmd.method === "startPaymentTransaction") return pending("chan-ref");
    return done("chan-ref", { result: "APPROVED", id: "REF-1", transactionType: "LINKED_REFUND" });
  });

  const result = await service.refundTransaction({ amount: 1, ref_num: "SALE-2" });

  assert.equal(result.refundType, "LINKED_REFUND");
  const starts = startCommands(sent);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].method, "startPaymentTransaction");
  assert.deepEqual(starts[0].parameters, {
    paymentGatewayId: GATEWAY,
    tenderType: "CARD",
    baseTransactionAmount: { value: 100, currencyCode: "USD" },
    originalTransId: "SALE-2",
    cardType: "CREDIT",
    transactionType: "LINKED_REFUND"
  });
});

test("refund without ref_num is a STANDALONE_REFUND", async () => {
  const { service, sent } = makeService((cmd) => {
    if (cmd.method === "startPaymentTransaction") return pending("chan-sa");
    return done("chan-sa", { result: "APPROVED", id: "REF-2" });
  });

  const result = await service.refundTransaction({ amount: 2.5 });

  assert.equal(result.refundType, "STANDALONE_REFUND");
  assert.equal(startCommands(sent)[0].parameters.transactionType, "STANDALONE_REFUND");
  assert.deepEqual(startCommands(sent)[0].parameters.baseTransactionAmount, {
    value: 250,
    currencyCode: "USD"
  });
});

test("BackEnd in progress becomes CWS_BUSY and is not retried", async () => {
  const { service, sent } = makeService(() =>
    done("chan-busy", { result: "FAILED", errors: ["BackEnd in progress"] })
  );

  await assert.rejects(
    () => service.refundTransaction({ amount: 1, ref_num: "SALE-3" }),
    (err) => err.code === "CWS_BUSY" && /BackEnd in progress/.test(err.message)
  );
  assert.equal(sent.length, 1);
  assert.equal(service.history.at(-1).code, "CWS_BUSY");
});

test("NotPermitted void becomes CWS_NOT_PERMITTED with a hint", async () => {
  const { service } = makeService(() =>
    done("chan-np", {
      result: "FAILED",
      errors: ["ECLTransactionInvalidTransactionForAccount", "ECLConvergeError NotPermitted"]
    })
  );

  await assert.rejects(
    () => service.voidTransaction({ ref_num: "SALE-4" }),
    (err) => err.code === "CWS_NOT_PERMITTED" && /processor/.test(err.hint)
  );
});

test("sale answers EMV application selection and reports CVM and AID", async () => {
  let polls = 0;
  const { service, sent } = makeService((cmd) => {
    if (cmd.method === "getCardReaderInfo") return { data: { completed: true, cardReaderInfo: { name: "L3600" } } };
    if (cmd.method === "startPaymentTransaction") return pending("chan-emv");
    if (cmd.method === "continuePaymentTransaction") return pending("chan-emv");
    polls += 1;
    if (polls === 1) {
      return pending("chan-emv", {
        requiredInformation: ["EmvApplicationSelectionRequired"],
        emvApplicationSelectionList: [
          { name: "Visa Debit      ", index: 0, aid: "A0000000031010" },
          { name: "US Debit        ", index: 1, aid: "A0000000980840" }
        ]
      });
    }
    return done("chan-emv", {
      result: "APPROVED",
      id: "SALE-EMV",
      authCode: "123456",
      cardEntryType: "EMV_CONTACT",
      iccCvmr: "PIN",
      iccAid: "A0000000031010",
      iccAppName: "Visa Debit      ",
      amountAuthorized: { value: 100, currencyCode: "USD" }
    });
  });

  const sale = await service.runSale({ amount: 1, orderId: "B2-19" });

  const cont = sent.find((c) => c.method === "continuePaymentTransaction");
  assert.deepEqual(cont.parameters, {
    EmvApplicationIdSelected: "A0000000031010",
    paymentGatewayId: GATEWAY,
    chanId: "chan-emv"
  });
  assert.equal(sale.transactionId, "SALE-EMV");
  assert.equal(sale.cardEntryType, "EMV_CONTACT");
  assert.equal(sale.cvm, "PIN");
  assert.equal(sale.emvAppName, "Visa Debit");
  assert.equal(sale.authorizedAmount, 1);
  assert.equal(startCommands(sent).filter((c) => c.method === "startPaymentTransaction").length, 1);
});

test("a second transaction while one is running is refused without calling CWS", async () => {
  const { service, sent } = makeService(() => {
    throw new Error("should not be called");
  });
  service.activeChanId = "chan-running";
  service.activeLabel = "sale";

  await assert.rejects(
    () => service.voidTransaction({ ref_num: "SALE-5" }),
    (err) => err.code === "CWS_BUSY"
  );
  assert.equal(sent.length, 0);
});

test("cancel with nothing running does not call CWS", async () => {
  const { service, sent } = makeService(() => {
    throw new Error("should not be called");
  });

  const result = await service.cancelCurrent();
  assert.equal(result.cancelled, false);
  assert.equal(sent.length, 0);
});
