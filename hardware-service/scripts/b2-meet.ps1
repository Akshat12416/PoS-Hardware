# Temporary helper for the B2 card session. Delete after card testing is finished.
# Load it once in each PowerShell window, from the hardware-service folder:
#   Set-ExecutionPolicy -Scope Process Bypass -Force; . .\scripts\b2-meet.ps1

$script:Bridge = "http://127.0.0.1:7001"
$script:ResultsFile = Join-Path (Split-Path $PSScriptRoot -Parent) "tmp\b2-results.csv"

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

function Write-B2Result {
  param($Response, [string]$Test, [string]$Card, $Amount)
  $p = $Response.paxResult
  if ($null -eq $p -and $null -ne $Response.response) { $p = $Response.response.paxResult }
  if ($null -eq $p) { $p = [pscustomobject]@{} }

  $approved = [bool]$Response.success
  $row = [pscustomobject]@{
    Time          = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Test          = $Test
    Card          = $Card
    Result        = $(if ($approved) { "APPROVED" } else { "NOT APPROVED" })
    Code          = $Response.code
    Message       = $Response.message
    Hint          = $Response.hint
    TransactionId = Get-B2First $Response.transactionId $p.id
    Auth          = Get-B2First $Response.authCode $p.authCode
    Brand         = Get-B2First $Response.cardBrand $p.cardScheme
    CardType      = Get-B2First $Response.cardType $p.cardType
    Entry         = Get-B2First $Response.cardEntryType $p.cardEntryType
    Fallback      = Get-B2First $Response.isFallback $p.isFallback
    CVM           = Get-B2First $Response.cvm $p.iccCvmr
    AID           = Get-B2First $Response.emvAid $p.iccAid
    Last4         = Get-B2First $Response.last4 $p.maskedPan
    Amount        = $Amount
  }

  if ($approved) {
    Write-Host "`n  $Test $Card : APPROVED" -ForegroundColor Green
  } else {
    Write-Host "`n  $Test $Card : NOT APPROVED ($($row.Code))" -ForegroundColor Red
  }
  $row | Format-List Result, Code, Message, Hint, TransactionId, Auth, Brand, CardType, Entry, Fallback, CVM, AID, Last4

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
  param([string]$Card = "TEST", [double]$Amount = 1.00)
  $order = "$Card-" + (Get-Date -Format "HHmmss")
  Write-Host "Sale `$$Amount for $Card (order $order). Customer can insert / tap / swipe now..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/initiate" @{ amount = $Amount; currency = "USD"; order_id = $order }
  Write-B2Result $r "SALE" $Card $Amount
  if ($r.success) {
    $global:B2LastSaleId = $r.transactionId
    $global:B2LastSaleCard = $Card
  }
}

function B2Void {
  param([string]$Id = $global:B2LastSaleId, [string]$Card = $global:B2LastSaleCard)
  if (-not $Id) { Write-Host "No sale id. Run B2Sale first or pass -Id." -ForegroundColor Yellow; return }
  B2WaitIdle
  Write-Host "Void of $Id (he does not swipe) ..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/void" @{ ref_num = $Id }
  Write-B2Result $r "VOID" $Card $null
}

function B2Refund {
  param([string]$Id = $global:B2LastSaleId, [double]$Amount = 1.00, [string]$CardType = "CREDIT", [string]$Card = $global:B2LastSaleCard)
  if (-not $Id) { Write-Host "No sale id. Run B2Sale first or pass -Id." -ForegroundColor Yellow; return }
  B2WaitIdle
  Write-Host "Linked refund of `$$Amount on $Id (no card needed) ..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $Amount; ref_num = $Id; card_type = $CardType }
  Write-B2Result $r "LINKED REFUND" $Card $Amount
}

function B2RefundLegacy {
  param([string]$Id = $global:B2LastSaleId, [double]$Amount = 1.00, [string]$Card = $global:B2LastSaleCard)
  if (-not $Id) { Write-Host "No sale id. Run B2Sale first or pass -Id." -ForegroundColor Yellow; return }
  B2WaitIdle
  Write-Host "Legacy linkedRefund method of `$$Amount on $Id ..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $Amount; ref_num = $Id; card_type = "CREDIT"; method = "linkedRefund" }
  Write-B2Result $r "LINKED REFUND LEGACY" $Card $Amount
}

function B2RefundCard {
  param([string]$Card = "TEST", [double]$Amount = 1.00)
  B2WaitIdle
  Write-Host "Card refund of `$$Amount. Customer: insert / tap / swipe $Card now..." -ForegroundColor Cyan
  $r = Invoke-B2Bridge POST "/payment/refund" @{ amount = $Amount }
  Write-B2Result $r "CARD REFUND" $Card $Amount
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
  Import-Csv $script:ResultsFile | Format-Table Time, Test, Card, Result, Code, Entry, CVM, TransactionId -AutoSize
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
Write-Host "B2 helper loaded. Commands:" -ForegroundColor Green
Write-Host "  B2Health                          check reader + gateway"
Write-Host "  B2WaitIdle                        wait until the last sale is finished"
Write-Host "  B2Sale -Card B2-03                `$1.00 sale, customer uses the card"
Write-Host "  B2Void                            void the last approved sale"
Write-Host "  B2Refund                          refund the last approved sale, no card"
Write-Host "  B2RefundLegacy                    try Elavon's older linkedRefund method"
Write-Host "  B2RefundCard -Card B2-03          refund to a card on the reader"
Write-Host "  B2Cancel                          cancel the running sale (2nd window)"
Write-Host "  B2Waiting / B2PickApp -Aid <aid>  see or answer a reader question"
Write-Host "  B2Lookup -Last4 1118              find old sales on the host"
Write-Host "  B2ResetReader                     put the reader back to idle"
Write-Host "  B2Results / B2Log                 results so far / last CWS messages"
Write-Host ""
