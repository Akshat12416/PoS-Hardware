# Hardware test results

Current results are in [POS_TESTED_HARDWARE.md](POS_TESTED_HARDWARE.md). This table is the short list.

## Automated (this repository)

| Check | Result | Notes |
|-------|--------|-------|
| `npm test` | pass (57/57) | Re-run 16 December 2026. Receipt, scale parse, scanner, config, auth, payment sale, partial approval, void, refund, demo devices |
| Local agent HTTP smoke | pass (13/13) | `node scripts/smoke-local.mjs` against `http://127.0.0.1:3001`. Last recorded before the December card test |
| Truthful diagnostics | pass | Keyboard and customer display stay `agent_integrated: false` |
| Physical Windows POS devices | run on CYGNUS-POS | See the table below. Cancel, void, refund, cloud forward, and reboot were not run |

## Physical ladder

| Step | Result | Evidence |
|------|--------|----------|
| Printer list / print | pass | 25 September 2026. Receipt line `TEST APPLE` on `EPSON TM-T88V ReceiptE4` |
| Scanner last barcode | pass | 25 September 2026. Barcode `201650053396` |
| Scale weight | pass | 25 September 2026. `10.4` lb, `stable` |
| Drawer open mode | pass | 9 October 2026. Printer kick on `EPSON RAW`. The drawer opened |
| Payment status (CWS + reader) | pass | 11 December 2026. Ready, idle, gateway open, reader detected, merchant `0037291` |
| $1.00 sale | pass | 11 December 2026. Card B2-03. Transaction `111226O67-A307C154-7DFE-491A-B59B-C291FC289B02`, auth `984959`. Request sent vendor id `sc945069` and partial approval `true` |
| Cancel / decline on the register | not run | Unit tests cover decline, cancel, void, and refund. No live cancel or decline |
| Void / refund on the register | not run | |
| Cloud forward after local pass | not run | |
| Reboot recovery | not run | |

Follow [HARDWARE_TEST_LADDER.md](HARDWARE_TEST_LADDER.md) for a new register.
