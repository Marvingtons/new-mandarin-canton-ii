import type { CSSProperties } from "react";
import Link from "next/link";
import Established from "@/components/Established";
import HiddenOn from "@/components/HiddenOn";
import HoursTable from "@/components/HoursTable";
import LocationMap from "@/components/LocationMap";
import { ModalorCredit } from "@/components/ModalorCredit";
import OpenNowChip from "@/components/OpenNowChip";
import Seal from "@/components/Seal";
import {
  directionsUrl,
  fullAddress,
  phoneLinks,
  restaurant,
  telHref,
  weeklyOpeningSummary,
} from "@/data/restaurant";
import { todaysCutoff } from "@/lib/hours";
import { getT } from "@/lib/i18n/server";

/** The band frames text, not a photo, so its mount stays transparent. */
const BAND_FILL = { "--frame-fill": "transparent" } as CSSProperties;

/**
 * The whole bottom of the site: one contact band, then one footer.
 *
 * It used to be three passes at the same information. A gold-boxed
 * HOURS / FIND US / CALL band on the homepage, then this footer repeating
 * FIND US and HOURS with the map, then a third phone list inside the
 * takeout strip just above — both numbers, the address, and an open/closed
 * pill all visible three times in one viewport. Now the band is the call
 * to action and the footer carries only what the band doesn't.
 *
 * The band lives here rather than on the homepage so the page ends the
 * same way everywhere, and so the status pill has exactly one home.
 */
export default async function Footer() {
  const t = await getT();
  /* Resolved server-side, in the restaurant's timezone. Safe to compute
     per request: every route is already dynamic (the root layout reads the
     locale cookie), so there is no prerendered HTML for a stale day to be
     baked into. */
  const cutoff = todaysCutoff();

  return (
    <footer className="mt-auto border-t-4 border-double border-gold/60 bg-ink text-ivory">
      {/* ---- CONTACT BAND: status, address, both numbers, directions.
              Status and address read as one left-aligned block; the three
              things a guest can DO sit together as equal actions. On mobile
              the whole thing becomes one column — status, address, then
              three full-width tap targets. ---- */}
      <div className="border-b border-gold/25">
        <div className="mx-auto max-w-5xl px-4 py-10 sm:py-12">
          {/* Padding goes on the inner element, never on .frame itself:
              .frame's own padding IS the mount, and being unlayered CSS it
              outranks a utility class — which is how this band ended up
              with its contents 2px from the edge. */}
          <div style={BAND_FILL} className="frame">
            <div className="flex flex-col gap-7 px-6 py-7 sm:flex-row sm:items-center sm:justify-between sm:gap-10 sm:px-9 sm:py-8">
              <div className="flex flex-col items-start gap-3">
                <OpenNowChip />
                <p className="text-sm leading-relaxed text-ivory/85">
                  {fullAddress}
                </p>
              </div>
              {/* Equal columns, so the two numbers and the directions link
                  read as one set of actions rather than two boxes and an
                  afterthought. */}
              <div className="grid w-full gap-3 sm:w-auto sm:grid-cols-3 sm:gap-4">
                {phoneLinks.map(({ phone, href }) => (
                  <a
                    key={phone}
                    href={href}
                    className="token-colors inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-lg border border-gold/60 px-6 py-3 font-display text-lg text-gold-light hover:border-gold hover:bg-gold hover:text-ink"
                  >
                    {phone}
                  </a>
                ))}
                <a
                  href={directionsUrl}
                  target="_blank"
                  rel="noopener"
                  className="arrow-link token-colors inline-flex min-h-12 items-center justify-center whitespace-nowrap rounded-lg border border-gold/60 px-6 py-3 text-sm font-semibold text-gold-light hover:border-gold hover:bg-gold hover:text-ink"
                >
                  {t("footer.getDirections")} <span className="arrow">→</span>
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ---- FOOTER: brand, the per-day table, the map ---- */}
      <div className="mx-auto grid max-w-5xl gap-x-16 gap-y-12 px-4 py-14 sm:grid-cols-3">
        <div>
          {/* THE LOCKUP, same order as the header and the brand board:
              seal, then the name, then 富源. The header stacks them
              horizontally because it is 86px tall; here they stack down
              the column. Same three pieces, same sequence, so the two
              read as one identity seen twice rather than as two. */}
          <Seal size={44} />
          <p className="mt-3 font-display text-xl">{restaurant.name}</p>
          {restaurant.chineseName && (
            <p
              lang="zh-Hant"
              className="mt-1 font-chinese text-sm tracking-[0.35em] text-gold-light"
            >
              {restaurant.chineseName}
            </p>
          )}
          {/* The brand board's rule-and-cuisine line. --gold, not
              --gold-light: this is STRUCTURE (a rule and the quiet line
              under it), which is the deep gold's whole job in the two-gold
              split. It reads 7.75:1 on ink.

              "· EST. 1995" is deliberately NOT in this line even though
              the brand board carries it there, because <Established />
              two lines below already states it and a footer that says the
              founding year twice in four lines reads as a mistake. The
              year itself is confirmed — the family's own written history
              opens with it (see features.foundingYear). */}
          <div className="mt-5 border-t border-gold/45 pt-3">
            <p className="text-[0.7rem] uppercase tracking-[0.28em] text-gold">
              {t("footer.cuisineLine")}
            </p>
          </div>
          {/* The site's ONE heritage beat, sitting with the seal so the two
              read as a single lockup. Year and tenure both come from
              restaurant.features.foundingYear. */}
          <Established withTenure className="mt-4" />
          <p className="mt-5 max-w-xs text-sm leading-relaxed text-ivory/70">
            {restaurant.tagline}
          </p>
        </div>
        {/* Hours and Find Us are what /contact IS, so on that page these
            two columns were the same headings and a second map, twice. */}
        <HiddenOn paths={["/contact"]}>
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-[0.25em] text-gold">
              {t("footer.hours")}
            </h2>
            {/* Summary and table are the same data at two resolutions, which
                is worth keeping — but the table is the answer, so the line
                above it is set quieter than the rows it introduces.

                text-sm, not text-xs. The 390 pass found the footer holding
                every remaining sub-14px sentence on the site — this line,
                the cutoff note below, the pickup line and the copyright —
                and unlike the small-caps labels around them, none of them
                is a label. They are sentences, and 12px running text on a
                phone is where "quieter" turns into "not read". Quiet is
                still carried by the opacity, which is what it was for. */}
            <p className="mt-3 text-sm leading-relaxed text-ivory/50">
              {weeklyOpeningSummary}
            </p>
            <HoursTable tone="dark" dense className="mt-4" />
            {/* The website's cutoff, under the hours it qualifies.
                TODAY's, not the week's: the owner set the cutoff to closing
                time, which made Saturday's 9:00 PM disagree with the rest of
                the week's 8:30. This line used to read
                `sharedLastOnlineOrder` and render NOTHING when the days
                disagreed — a rule written to stop one number standing in for
                two, which on the day it fired would instead have published
                no cutoff at all. It names today's and the number is always
                true. */}
            {cutoff && (
              <p className="mt-3 text-sm leading-relaxed text-ivory/50">
                {t("footer.lastOnlineOrder", { time: cutoff.label })}
              </p>
            )}
            {/* HOLIDAY HOURS, and the only place besides /contact that says
                so. It sits under the hours because that is the claim it
                qualifies, and it is deliberately NOT a third band on the
                menu page — the notice card there stays two lines.

                "please call ahead" IS the phone link rather than sitting
                beside a spelled-out number: this footer already prints both
                numbers as full-size buttons in the contact band above, and a
                third copy in the hours column would be the same fact three
                times in one screen. */}
            <p className="mt-3 text-sm leading-relaxed text-ivory/50">
              {t("hours.holidayLead")}{" "}
              <span aria-hidden="true" className="text-ivory/25">
                ·
              </span>{" "}
              <a
                href={telHref}
                className="tap token-colors underline decoration-gold/50 underline-offset-4 hover:text-ivory/85"
              >
                {t("hours.holidayCall")}
              </a>{" "}
              {/* text-ivory-muted, not ivory/40. At /40 this measured
                  3.53:1 on ink — the one colour-contrast failure in the
                  whole audit. There is no alpha that is both quieter than
                  the /50 line it sits in AND readable, so this stops
                  trying to be quieter than its own sentence: the Noto
                  Serif TC face and the lang switch are what set it apart
                  now, which is the distinction that was doing the work
                  anyway. See --ivory-muted in globals.css. */}
              <span lang="zh-Hant" className="font-chinese text-ivory-muted">
                {t("hours.holidayZh")}
              </span>
            </p>
          </div>
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-[0.25em] text-gold">
              {t("footer.findUs")}
            </h2>
            {/* Directions off: the band above carries that link, and is the
                tappable copy of the address. This one is context for the map,
                so it sits with it — clear of the frame's edge. */}
            <LocationMap showDirections={false} facade className="mt-3 max-w-sm" />
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-ivory/60">
              {fullAddress}
            </p>
          </div>
        </HiddenOn>
      </div>

      <div className="border-t border-ivory/10 px-4 py-7 text-center text-sm leading-relaxed text-ivory/50">
        {/* Stated sitewide: we never deliver, and a customer should never have
            to reach the cart to find that out.
            English only, deliberately. The customer-facing site carries no
            functional 中文 — 富源 is its one Chinese moment — so a 自取 here
            would be the first half-translated label on the page. The kitchen
            ticket, which IS Chinese-primary, already prints 取餐. */}
        <p className="text-ivory/60">
          {t("footer.pickupOnly")} · {t("footer.allergyQuestions")}
        </p>
        <p className="mt-2.5">
          © {new Date().getFullYear()} {restaurant.name}
        </p>
        {/* Legal and credit on one line, at the same weight as each other.
            Muted on purpose: these have to be FINDABLE, not prominent —
            somebody deciding whether to hand over a phone number needs to
            be able to reach the privacy page without hunting, and nobody
            else should have to look at it.

            ivory/60, not ivory/40. At /40 these measured 3.5:1 on ink,
            which is under the 4.5:1 they need — so "findable" was not
            actually true for anyone whose eyes are not perfect, and the
            privacy link is the one on this row that has to be. /60 is
            6.25:1 and still reads quiet, because it is three short links
            on their own row rather than a full-width statement.

            They were also 41x20, 35x20 and 102x20 at 390 — the smallest
            targets in the footer, on the row a customer reaches for
            precisely when they are being careful. `tap` takes each to 44px
            without moving the row; the 10px gaps plus the middots leave
            24px between neighbours, so the extended targets clear each
            other by 14. */}
        <p className="mt-2.5 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1">
          <Link
            href="/privacy"
            className="tap text-ivory/60 transition-colors hover:text-ivory/85"
          >
            {t("footer.privacy")}
          </Link>
          <span aria-hidden="true" className="text-ivory/25">
            ·
          </span>
          <Link
            href="/terms"
            className="tap text-ivory/60 transition-colors hover:text-ivory/85"
          >
            {t("footer.terms")}
          </Link>
          <span aria-hidden="true" className="text-ivory/25">
            ·
          </span>
          {/* The credit fades itself to 0.72 and back to 1 on hover, from
              whatever colour it inherits. Handing it ivory/85 lands it at
              ~ivory/61 at rest and ivory/85 on hover: the same two steps as
              Privacy and Terms beside it. It brings its own 44px height, so
              the -my pulls that back out of the row's line box the way
              `tap` does for its neighbours. */}
          <span className="-my-2.5 flex text-ivory/85">
            <ModalorCredit mark={false} />
          </span>
        </p>
      </div>
    </footer>
  );
}
