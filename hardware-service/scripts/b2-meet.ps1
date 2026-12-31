# Temporary helper for the Elavon certification card session. Delete after certification.
# Load it once in each PowerShell window, from the hardware-service folder:
#   Set-ExecutionPolicy -Scope Process Bypass -Force; . .\scripts\b2-meet.ps1

$script:Bridge = "http://127.0.0.1:7001"
$script:ResultsFile = Join-Path (Split-Path $PSScriptRoot -Parent) "tmp\cert-results.csv"
if ($null -eq $global:B2Sales) { $global:B2Sales = @{} }

function Invoke-B2Bridge {
  param([string]$Method, [string]$Path, $Body)
  $params = @{ Method = $Method; Uri = "$script:Bridge$Path"; TimeoutSec = 200 }
  if ($null -ne $Body) {
    $params.ContentType = "application/json"
    $params.Body = ($Body | ConvertTo-Json -Depth 6 -Compress)
  }
  try {
    Invoke-RestMethod @params
  } catch {
    $raw = $_.ErrorDetails.Message
    if ($raw) {
      try { $raw | ConvertFrom-Json } catch { [pscustomobject]@{ success = $false; code = "BAD_RESPONSE"; message = $raw } }
    } else {
      [pscustomobject]@{
        success = $false
        code    = "NO_RESPONSE"
        message = $_.Exception.Message
        hint    = "Is the helper window (node pax-bridge\server.mjs) still running?"
      }
    }
  }
}

function Get-B2First {
  foreach ($v in $args) { if ($null -ne $v -and "$v" -ne "") { return $v } }
  return $null
}

function Resolve-B2Parent {
  param([string]$Id, [string]$ParentCase, [string]$Card)
  if ($ParentCase -and $global:B2Sales.ContainsKey($ParentCase)) {
    $p = $global:B2Sales[$ParentCase]
    return [pscustomobject]@{
      Id     = Get-B2First $Id $p.TransactionId
      Amount = $p.Amount
      Card   = Get-B2First $Card $p.Card
      Case   = $ParentCase
    }
  }
  return [pscustomobject]@{
    Id     = Get-B2First $Id $global:B2LastSaleId
    Amount = $global:B2LastSaleAmount
    Card   = Get-B2First $Card $global:B2LastSaleCard
    Case   = $global:B2LastSaleCase
  }
}

function Write-B2Result {
  param($Response, [string]$Test, [string]$Card, $Amount, [string]$Case = "", [string]$ParentCase = "")
  $p = $Response.paxResult
  if ($null -eq $p -and $null -ne $Response.response) { $p = $Response.response.paxResult }
  if ($null -eq $p) { $p = [pscustomobject]@{} }

  $approved = [bool]$Response.success
  $partial = [bool](Get-B2First $Response.partial $Response.response.partial $false)
  $authorized = Get-B2First $Response.authorizedAmount $Response.response.authorizedAmount
  $balanceDue = Get-B2First $Response.balanceDue $Response.response.balanceDue

  $row = [pscustomobject]@{
    Time             = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Case             = $Case
    ParentCase       = $ParentCase
    Test             = $Test
    Card             = $Card
    Result           = $(if ($approved -and $partial) { "PARTIAL APPROVED" } elseif ($approved) { "APPROVED" } else { "NOT APPROVED" })
    Code             = $Response.code
    Message          = $Response.message
    Hint             = $Response.hint
    RequestedAmount  = $Amount
    AuthorizedAmount = $authorized
    Partial          = $partial
    BalanceDue       = $balanceDue
    TransactionId    = Get-B2First $Response.transactionId $p.id
    Auth             = Get-B2First $Response.authCode $p.authCode
    Brand            = Get-B2First $Response.cardBrand $p.cardScheme
    CardType         = Get-B2First $Response.cardType $p.cardType
    Entry            = Get-B2First $Response.cardEntryType $p.cardEntryType
    Fallback         = Get-B2First $Response.isFallback $p.isFallback
    CVM              = Get-B2First $Response.cvm $p.iccCvmr
    AID              = Get-B2First $Response.emvAid $p.iccAid
    Last4            = Get-B2First $Response.last4 $p.maskedPan
  }

  $label = if ($Case) { "$Case $Test $Card" } else { "$Test $Card" }
  if ($approved -and $partial) {
    Write-Host "`n  $label : PARTIAL APPROVED (charged $authorized, balance due $balanceDue)" -ForegroundColor Yellow
  } elseif ($approved) {
    Write-Host "`n  $label : APPROVED" -ForegroundColor Green
  } else {
    Write-Host "`n  $label : NOT APPROVED ($($row.Code))" -ForegroundColor Red
  }
  $row | Format-List Case, ParentCase, Result, Code, Message, Hint, RequestedAmount, AuthorizedAmount, Partial, BalanceDue, TransactionId, Auth, Brand, CardType, Entry, Fallback, CVM, AID, Last4

  $dir = Split-Path $script:ResultsFile -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  $row | Export-Csv -Path $script:ResultsFile -Append -NoTypeInformation
}

function B2Health {
  $h = Invoke-B2Bridge GET "/health"
  [pscustomobject]@{
    Ready    = $h.ready
    Status   = $h.status
    Gateway  = $h.gateway_open
    Reader   = $h.reader_detected
    Merchant = $h.converge_merchant_id
    Waiting  = ($h.pending_input.requiredInformation -join ",")
    Message  = Get-B2First $h.message $h.cws_error
  } | Format-List
}

function B2WaitIdle {
  Write-Host "Waiting until the reader is idle..." -ForegroundColor Cyan
  for ($i = 0; $i -lt 30; $i++) {
    $h = Invoke-B2Bridge GET "/health"
    $waiting = $h.pending_input.requiredInformation
    if ($h.status -eq "idle" -and -not $waiting) {
      Write-Host "Idle." -ForegroundColor Green
      return
    }
    Start-Sleep -Seconds 2
  }
  Write-Host "Still busy. Ask him to press the red X once, then run B2ResetReader." -ForegroundColor Yellow
}

function B2Sale {
  param(
    [string]$Card = "TEST",
    [double]$Amount = 1.00,
    [string]$Case = ""
  )
  $order = if ($Case) { $Case } else { "$Card-" + (Get-Date -Format "HHmmss") }
  $amtText = "{0:N2}" -f $Amount
  Write-Host "Sale `$$amtText for $Card (order $order). Customer can insert / tap / swipe now..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/initiate" @{ amount = $Amount; currency = "USD"; order_id = $order }
  Write-B2Result $r "SALE" $Card $Amount $Case ""
  if ($r.success) {
    $global:B2LastSaleId = $r.transactionId
    $global:B2LastSaleCard = $Card
    $global:B2LastSaleAmount = $Amount
    $global:B2LastSaleCase = $Case
    if ($Case) {
      $global:B2Sales[$Case] = [pscustomobject]@{
        TransactionId = $r.transactionId
        Card          = $Card
        Amount        = $Amount
      }
    }
  }
}

function B2Void {
  param(
    [string]$Id = "",
    [string]$Card = "",
    [string]$Case = "",
    [string]$ParentCase = ""
  )
  $parent = Resolve-B2Parent -Id $Id -ParentCase $ParentCase -Card $Card
  if (-not $parent.Id) { Write-Host "No sale id. Run B2Sale first, or pass -ParentCase or -Id." -ForegroundColor Yellow; return }
  B2WaitIdle
  Write-Host "Void of $($parent.Id) (parent $($parent.Case), no card needed)..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/void" @{ ref_num = $parent.Id }
  Write-B2Result $r "VOID" $parent.Card $parent.Amount $Case $parent.Case
}

function B2Refund {
  param(
    [string]$Id = "",
    [Nullable[double]]$Amount = $null,
    [string]$CardType = "CREDIT",
    [string]$Card = "",
    [string]$Case = "",
    [string]$ParentCase = ""
  )
  $parent = Resolve-B2Parent -Id $Id -ParentCase $ParentCase -Card $Card
  if (-not $parent.Id) { Write-Host "No sale id. Run B2Sale first, or pass -ParentCase or -Id." -ForegroundColor Yellow; return }
  $useAmount = if ($null -ne $Amount) { [double]$Amount } else { $parent.Amount }
  if ($null -eq $useAmount -or $useAmount -le 0) {
    Write-Host "No refund amount found. Pass -Amount explicitly (example: B2Refund -Amount 20.00)." -ForegroundColor Yellow
    return
  }
  $amtText = "{0:N2}" -f $useAmount
  B2WaitIdle
  Write-Host "Linked refund of `$$amtText on $($parent.Id) (parent $($parent.Case), cardType $CardType, no card needed)..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $useAmount; ref_num = $parent.Id; card_type = $CardType }
  Write-B2Result $r "LINKED REFUND" $parent.Card $useAmount $Case $parent.Case
}

function B2RefundLegacy {
  param(
    [string]$Id = "",
    [Nullable[double]]$Amount = $null,
    [string]$CardType = "CREDIT",
    [string]$Card = "",
    [string]$Case = "",
    [string]$ParentCase = ""
  )
  $parent = Resolve-B2Parent -Id $Id -ParentCase $ParentCase -Card $Card
  if (-not $parent.Id) { Write-Host "No sale id. Run B2Sale first, or pass -ParentCase or -Id." -ForegroundColor Yellow; return }
  $useAmount = if ($null -ne $Amount) { [double]$Amount } else { $parent.Amount }
  if ($null -eq $useAmount -or $useAmount -le 0) {
    Write-Host "No refund amount found. Pass -Amount explicitly (example: B2RefundLegacy -Amount 20.00)." -ForegroundColor Yellow
    return
  }
  $amtText = "{0:N2}" -f $useAmount
  B2WaitIdle
  Write-Host "Legacy linkedRefund method of `$$amtText on $($parent.Id) (cardType $CardType)..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $useAmount; ref_num = $parent.Id; card_type = $CardType; method = "linkedRefund" }
  Write-B2Result $r "LINKED REFUND LEGACY" $parent.Card $useAmount $Case $parent.Case
}

function B2RefundCard {
  param(
    [string]$Card = "TEST",
    [Parameter(Mandatory = $true)][double]$Amount,
    [string]$Case = ""
  )
  $amtText = "{0:N2}" -f $Amount
  B2WaitIdle
  Write-Host "Card refund of `$$amtText. Customer: insert / tap / swipe $Card now..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $Amount }
  Write-B2Result $r "CARD REFUND" $Card $Amount $Case ""
}

function B2Cancel {
  Invoke-B2Bridge POST "/payment/cancel" | Format-List success, cancelled, message, code
}

function B2Waiting {
  $w = Invoke-B2Bridge GET "/debug/pending"
  if (-not $w.pending_input) { Write-Host "Nothing is waiting. Running: $($w.active_transaction)" -ForegroundColor Green; return }
  Write-Host "CWS is waiting for: $($w.pending_input.requiredInformation -join ', ')" -ForegroundColor Yellow
  if ($w.pending_input.emvApplicationSelectionList) {
    $w.pending_input.emvApplicationSelectionList | Format-Table index, name, aid -AutoSize
  }
  if ($w.pending_input.autoSelectedApplication) {
    Write-Host "Already auto-picked: $($w.pending_input.autoSelectedApplication.name) $($w.pending_input.autoSelectedApplication.aid)"
  }
}

function B2PickApp {
  param([Parameter(Mandatory = $true)][string]$Aid)
  Invoke-B2Bridge POST "/payment/continue" @{ fields = @{ EmvApplicationIdSelected = $Aid } } | Format-List success, code, message
}

function B2Lookup {
  param([string]$Last4 = "", [string]$From = "", [string]$To = "")
  $q = @()
  if ($Last4) { $q += "last4=$Last4" }
  if ($From) { $q += "from=$From" }
  if ($To) { $q += "to=$To" }
  $r = Invoke-B2Bridge GET ("/debug/lookup?" + ($q -join "&"))
  if (-not $r.success) { $r | Format-List code, message, hint; return }
  Write-Host "$($r.count) transaction(s)" -ForegroundColor Cyan
  $r.transactions | Format-Table date, transactionType, amount, amountRefunded, voidable, cardScheme, maskedPan, id -AutoSize
}

function B2ResetReader {
  Invoke-B2Bridge POST "/debug/reset-reader" | Format-List success, code, message
}

function B2Results {
  if (-not (Test-Path $script:ResultsFile)) { Write-Host "No results yet." ; return }
  Import-Csv $script:ResultsFile | Format-Table Case, ParentCase, Test, Card, Result, RequestedAmount, AuthorizedAmount, Partial, BalanceDue, Auth, TransactionId, Code -AutoSize
  Write-Host "File: $script:ResultsFile"
}

function B2Log {
  param([int]$Count = 10)
  $r = Invoke-B2Bridge GET "/debug/log?limit=$Count"
  $r.entries | ForEach-Object {
    $b = $_.response.data.paymentGatewayCommand
    [pscustomobject]@{
      At     = $_.at
      Method = $_.method
      Done   = $b.completed
      Needs  = ($b.requiredInformation -join ",")
      Result = $b.paymentTransactionData.result
      Errors = ($b.paymentTransactionData.errors -join " / ")
    }
  } | Format-Table -AutoSize -Wrap
}

function B2AgentStatus {
  $cfgPath = Join-Path (Split-Path $PSScriptRoot -Parent) "config.json"
  $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
  $h = @{ "x-terminal-id" = $cfg.terminal_uid; "x-agent-secret" = $cfg.agent_secret }
  try {
    Invoke-RestMethod -Uri "http://127.0.0.1:3001/api/payment/status" -Headers $h -TimeoutSec 20 |
      Format-List success, ready, cws_reachable, reader_detected, gateway_open, message
  } catch {
    Write-Host "Agent on 3001 did not answer: $($_.Exception.Message)" -ForegroundColor Red
  }
}

Write-Host ""
Write-Host "Elavon cert helper loaded. Commands:" -ForegroundColor Green
Write-Host "  B2Health                                      check reader + gateway"
Write-Host "  B2WaitIdle                                    wait until the last sale is finished"
Write-Host "  B2Sale -Case RET-001 -Card B2-03 -Amount 10   run a sale (customer uses card)"
Write-Host "  B2Void -Case RET-006 -ParentCase RET-005      void a linked sale (no card)"
Write-Host "  B2Refund -Case RET-008 -ParentCase RET-007    linked refund using parent amount"
Write-Host "  B2RefundLegacy -Case RET-008 -ParentCase RET-007  try older linkedRefund method"
Write-Host "  B2RefundCard -Card B2-06 -Amount 10           refund to a card on the reader"
Write-Host "  B2Cancel                                      cancel the running sale (2nd window)"
Write-Host "  B2Waiting / B2PickApp -Aid <aid>              see or answer a reader question"
Write-Host "  B2Lookup -Last4 0011                          find old sales on the host"
Write-Host "  B2ResetReader                                 put the reader back to idle"
Write-Host "  B2Results / B2Log                             Excel-ready results / last CWS messages"
Write-Host ""
