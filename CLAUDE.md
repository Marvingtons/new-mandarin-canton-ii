@AGENTS.md

## Do not touch

Production is used daily by a restaurant. Do not change these during cleanup or refactoring. Change one only when the task is explicitly about it:

- The CloudPRNT delivery route: `src/app/api/print/[secret]` and `src/lib/print`
- The R2 upload path: `src/lib/print/jobStore.ts` and `prerender.ts`
- The ticket raster renderer: `src/lib/ticket`
- The Chinese font subsetting output: `src/app/fonts`, `public/fonts`, `src/lib/ticket/font-data.ts`
- The Twilio verify flow: `src/app/api/otp` and `src/lib/otp`
- The order save path: `src/app/api/orders`, `src/app/api/kitchen/orders`, `src/lib/orders/compose.ts`, `requestSchema.ts` and `repository.ts`
- Any SQL migration already applied: `src/lib/db/migrations/*.sql`

If a cleanup would require editing one of these, list it and skip it. See `CLEANUP.md`.
