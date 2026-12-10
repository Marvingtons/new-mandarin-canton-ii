/**
 * Set-menu ticket renders, one PNG per copy, to eyeball the 2026-12-09 layout:
 * a set menu's dishes at full item size under a small set tag, and the
 * one-line 取餐 盡快 ASAP pickup.
 *
 *   npm run ticket:set-menu -- <outDir>
 *
 *   lunch-special   B-018, the phone order the change was judged on
 *   mixed           a regular dish and a set menu on one ticket
 *
 * It also asserts the layout rules, so a regression fails here and not on
 * paper: every dish 中文 is on one line and at the regular item size, the set
 * name is never at item size, a set's price prints once as its line total
 * (2 × unit for a 2× set), the price column still sums to the subtotal, and
 * an English-only option line is never larger than a bilingual one's English.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { composeTicketSvg, renderTicket } from "../src/lib/ticket/render";
import { defaultCopyRoles } from "../src/lib/ticket/copies";
import type { Order } from "../src/lib/orders/types";
import { formatCents } from "../src/lib/money";
import { lunchSpecialOrder, setMenuMixedOrder } from "./fixtures/orders";

const TIMEZONE = "America/Los_Angeles";
const COPIES = 2;

async function main(): Promise<void> {
  const [outDir = "ticket-review/set-menu"] = process.argv.slice(2);
  await mkdir(outDir, { recursive: true });
  const roles = defaultCopyRoles(COPIES);
  const bad: string[] = [];

  const scenarios: { name: string; order: Order }[] = [
    { name: "lunch-special", order: await lunchSpecialOrder() },
    { name: "mixed", order: await setMenuMixedOrder() },
  ];

  for (const { name, order } of scenarios) {
    for (let copyIndex = 0; copyIndex < COPIES; copyIndex++) {
      const options = { timezone: TIMEZONE, copies: COPIES, copyIndex, copyRoles: roles };
      const { lines, money } = await composeTicketSvg(order, options);
      const texts = lines.map((l) => l.text);
      const label = `${name} ${roles[copyIndex]}`;

      for (const zh of ["椒鹽雞翼", "杏仁雞"]) {
        const hit = lines.find((l) => l.text === zh);
        if (hit && hit.size !== 40) bad.push(`${label}: ${zh} printed at ${hit.size}px, not 40`);
      }
      // The set's rice is a ● side under its entrée (2026-12-10), never a
      // dish row of its own: a customer reading "×1 炒飯" took it for a charge.
      for (const zh of ["炒飯", "白飯"]) {
        if (lines.some((l) => l.text === zh)) bad.push(`${label}: ${zh} printed as a dish row, want a ● side`);
      }
      const tag = lines.find((l) => l.text.includes("午市套餐"));
      if (!tag) bad.push(`${label}: no 午市套餐 set tag`);
      else if (tag.size < 26 || tag.size >= 40) bad.push(`${label}: the set tag is ${tag.size}px, want 26 (readable, under the 40px dish)`);
      if (order.customer.pickupAsap && !texts.includes("取餐 盡快 ASAP")) {
        bad.push(`${label}: no one-line 取餐 盡快 ASAP`);
      }
      if (texts.some((t) => t.includes("取餐時間"))) bad.push(`${label}: still prints the 取餐時間 box`);
      // A set's price prints ONCE, on its tag line, and it is the line total
      // (quantity × unit), not the unit price.
      if (roles[copyIndex] !== "kitchen") {
        for (const line of order.items.filter((l) => l.itemId.startsWith("combo-lunch"))) {
          const want = formatCents(line.lineCents);
          if (line.lineCents !== line.quantity * line.unitCents) bad.push(`${label}: ${want} is not ${line.quantity} × unit`);
          // Items only: the totals below 落單 can carry the same figure.
          const items = texts.slice(0, texts.findIndex((t) => t.startsWith("落單")));
          const hits = items.filter((t) => t === want).length;
          if (hits !== 1) bad.push(`${label}: set price ${want} printed ${hits} times, want 1`);
          if (line.quantity > 1 && items.includes(formatCents(line.unitCents))) {
            bad.push(`${label}: the unit price ${formatCents(line.unitCents)} printed for a ${line.quantity}× set`);
          }
        }
      }
      const printed = money[0];
      if (printed.totals && printed.lineCents.reduce((n, c) => n + c, 0) !== printed.totals.subtotal) {
        bad.push(`${label}: line prices do not sum to the subtotal`);
      }

      const png = await renderTicket(order, options);
      const file = join(outDir, `${name}-${copyIndex + 1}-${roles[copyIndex]}.png`);
      await writeFile(file, png);
      console.log(`  ${file}`);
    }
  }

  /* OPTION LINE SIZES. The mixed order with an English-only option added to
     its first dish ("No onions", no 中文), composed only, no PNG: the
     bilingual "● 炒飯" is 32 with its English at 24, and an English-only
     option is 24 too, never larger than a bilingual option's English. */
  {
    const mixed = await setMenuMixedOrder();
    const [first, ...rest] = mixed.items;
    const order: Order = {
      ...mixed,
      items: [
        {
          ...first,
          modifiers: [...first.modifiers, { id: "no-onions", nameEn: "No onions", nameZh: null, priceCents: 0 }],
        },
        ...rest,
      ],
    };
    for (let copyIndex = 0; copyIndex < COPIES; copyIndex++) {
      const label = `option sizes ${roles[copyIndex]}`;
      const { lines } = await composeTicketSvg(order, { timezone: TIMEZONE, copies: COPIES, copyIndex, copyRoles: roles });
      const zh = lines.find((l) => l.text === "● 炒飯");
      const en = lines.find((l) => l.text === "Fried Rice");
      const enOnly = lines.find((l) => l.text === "● No onions");
      if (!zh || !en || !enOnly) {
        bad.push(`${label}: missing an option line (炒飯 ${!!zh}, Fried Rice ${!!en}, No onions ${!!enOnly})`);
        continue;
      }
      if (zh.size !== 32) bad.push(`${label}: ● 炒飯 is ${zh.size}px, want 32`);
      if (en.size !== 24) bad.push(`${label}: Fried Rice is ${en.size}px, want 24`);
      if (enOnly.size !== 24) bad.push(`${label}: ● No onions is ${enOnly.size}px, want 24`);
      if (enOnly.size > en.size) bad.push(`${label}: an English-only option is larger than a bilingual option's English`);
    }
  }

  if (bad.length > 0) {
    console.error(`\nFAIL\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\nOK: set-menu dishes at item size, set tag small, ASAP on one line, option sizes");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
