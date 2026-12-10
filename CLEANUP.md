# Cleanup, 2026-12-01

Baseline `a5b40c7`. Dead code, old reports and orphaned files only. No behaviour, database, dependency or protected file changes.

## Removed (one revertable commit per row)

| What | Why |
| --- | --- |
| Screenshots: `shots/{v1,app,compare}`, `pos-speed`, `beverages`, `printer-pool`, `cancel-pin`, 12 in `pos-portion`, `sheet-scope.png`, old `ticket-review`; plus `kitchen-mockups/shoot-app.mjs` | Nothing links to them; the script drives the removed dine-in UI |
| Reports: GAP_REPORT, DESIGN_AUDIT, BUILD_STATUS, STAFF_FOLLOWUP_REPORT, menu-price-reconciliation, POS_LANDSCAPE_REPORT, the migration-baseline captures | Finished work; text is in git history |
| Unused classes in `globals.css` | No element uses them |
| `formatHour` | No callers |
| Five starter SVGs, `bg-red.webp` | No references |
| `scripts/stubs/server-only.js`, `scripts/beverages-sample.ts` | No references |
| Stale comments, and the migrations README (corrected, not removed) | Said the app no longer reads `is_addon`; every daily report does |

## Kept, and why

- **`maskWipe` and the `SUPABASE_*` example lines:** unused, but their own comments say they are kept on purpose.
- **Dine-in channel and `is_addon`:** old orders and every daily report still use them. Dropping the column breaks reports; dropping the channel changes report codes.
- **Bag copy and auto pickup box:** already gone. The SCHEDULED, ASAP and PICKUP boxes are live.
- **`pg-cloudflare`:** looks unused, but production database connections need it.
- **Test-only exports** (`summarizeDay`, `readReportRows`, `sellsTrays`): the deploy gate calls them.
- **Protected, so skipped:** `markPrinted`, `getOrderByIdempotencyKey`, `printerTableModeForTests`, the diagnostics in the print route and `cloudprnt.ts`, `PRINT_CONFIRM_TEST_DELAY_MS`.

## Needs your decision

1. `dictionary.ts` `banner.onlineUntilZh` (Spanish): hardcoded 8:30, wrong on Saturday (9:00). Visible, so not fixed here.
2. `tenant.server.ts` falls back to tenant `new-mandarin-canton`; production is `nmc`.
3. 182 Spanish strings and 8 menu descriptions have not had native review.
4. Delete or keep: `maskWipe`, `SUPABASE_*`, `tipPresets`, 33 unused motif SVGs, `hero-poster-plate.jpg`, DIAGNOSIS and the printer readiness reports.
5. Four unused kitchen i18n keys (`printer.reported`, `pos.sent`, `edit.loading`, `report.loading`): remove after the phone board lands.
6. Duplicate helpers: `safeEqual` x4, `readCookie` x2, `parse12h` x2, script `check()` x17.
7. `printerIdentity.ts` and `verify-printer-mac.ts` likely contain the real printer's MAC.
8. BACKLOG R5 (`.lacquer-vignette`) is now moot. The README still describes early components.
