import "./modalor-credit.css";

type Props = {
  /** Show the Modalor mark before the text. Turn off for tight or minimal footers. */
  mark?: boolean;
  className?: string;
};

/**
 * Footer credit for client sites. Server component, no JavaScript shipped.
 * Inherits font and color from the footer it sits in.
 */
export function ModalorCredit({ mark = true, className }: Props) {
  return (
    <a
      className={["modalor-credit", className].filter(Boolean).join(" ")}
      href="https://modalor.com"
      target="_blank"
      rel="noopener"
    >
      {mark && (
        <svg viewBox="-8 0 116 70" fill="currentColor" aria-hidden="true">
          <path
            className="modalor-credit__l"
            d="M5 70A5 5 0 0 1 0 65L0 5A5 5 0 0 1 5 0C20 0 38 12 50 24.5L50 28.5C38 34 24 52 19 70Z"
          />
          <path
            className="modalor-credit__r"
            d="M95 70A5 5 0 0 0 100 65L100 5A5 5 0 0 0 95 0C80 0 62 12 50 24.5L50 28.5C62 34 76 52 81 70Z"
          />
        </svg>
      )}
      <span className="modalor-credit__text">Site by Modalor</span>
    </a>
  );
}
