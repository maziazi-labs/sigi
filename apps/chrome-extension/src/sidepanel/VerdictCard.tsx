import type { SubnetId, VerdictCard as VerdictCardData } from "@sigi/shared-types";
import {
  STATUS_META,
  formatLatency,
  formatRiskScore,
  formatTrustScore,
  formatUsd,
  safeExternalUrl,
} from "../lib/verdict.js";

const SUBNET_LABELS: Record<SubnetId, string> = {
  SN34_BITMIND: "BitMind SN34",
  SN22_DESEARCH: "Desearch SN22",
  SN23_TRISHOOL: "Trishool SN23",
  SN4_TARGON: "Targon SN4",
  SN64_CHUTES: "Chutes SN64",
};

/**
 * Renders untrusted Core API strings as React text nodes only. React escapes
 * them, and source hrefs are restricted to http(s) by `safeExternalUrl`, so no
 * `dangerouslySetInnerHTML` is required anywhere in the Side Panel.
 */
export function VerdictCard({ card }: { card: VerdictCardData }) {
  const meta = STATUS_META[card.verdict.status];

  return (
    <article className="verdict" aria-live="polite">
      <header className="verdict__header">
        <span
          className="badge"
          style={{ color: meta.color, borderColor: meta.color, background: meta.background }}
        >
          <span className="badge__dot" style={{ background: meta.color }} />
          {meta.label}
        </span>
        <div className="score">
          <span className="score__value mono">{formatTrustScore(card.verdict.trust_score)}</span>
          <span className="score__label">trust score</span>
        </div>
      </header>

      <h2 className="verdict__headline">{card.verdict.headline}</h2>

      <ul className="reasons">
        {card.verdict.reasons.map((reason, index) => (
          <li key={`${index}-${reason}`}>{reason}</li>
        ))}
      </ul>

      {card.verdict.overrides_triggered.length > 0 && (
        <div className="chips" aria-label="Overrides triggered">
          {card.verdict.overrides_triggered.map((override) => (
            <span className="chip" key={override}>
              {override.replaceAll("_", " ")}
            </span>
          ))}
        </div>
      )}

      <section className="section" aria-label="Sources">
        <h3>Sources</h3>
        {card.sources.length === 0 ? (
          <p className="muted">No external sources were returned.</p>
        ) : (
          <ul className="sources">
            {card.sources.map((source, index) => {
              const href = safeExternalUrl(source.url);
              return (
                <li className="source" key={`${source.url}-${index}`}>
                  <div className="source__title">
                    {href ? (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {source.title}
                      </a>
                    ) : (
                      <span>{source.title}</span>
                    )}
                    <span className="source__platform">{source.platform}</span>
                  </div>
                  {source.snippet && <p className="source__snippet">{source.snippet}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="section" aria-label="Subnet signals">
        <h3>5-subnet signals</h3>
        <table className="signals">
          <thead>
            <tr>
              <th scope="col">Subnet</th>
              <th scope="col">Status</th>
              <th scope="col">Risk</th>
              <th scope="col">Latency</th>
            </tr>
          </thead>
          <tbody>
            {card.signals.map((signal) => (
              <tr key={signal.subnet}>
                <td>{SUBNET_LABELS[signal.subnet]}</td>
                <td>
                  <span className={`signal-status signal-status--${signal.status}`}>
                    {signal.status.replaceAll("_", " ")}
                  </span>
                </td>
                <td className="mono">{formatRiskScore(signal.risk_score)}</td>
                <td className="mono">{formatLatency(signal.latency_ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ul className="signal-summaries">
          {card.signals.map((signal) => (
            <li key={`${signal.subnet}-summary`}>
              <span className="muted">{SUBNET_LABELS[signal.subnet]}:</span> {signal.summary}
            </li>
          ))}
        </ul>
      </section>

      <footer className="verdict__footer">
        <span className="mono">{formatLatency(card.telemetry.total_latency_ms)}</span>
        <span className="mono">{formatUsd(card.telemetry.estimated_cost_usd)}</span>
        {card.cached && <span className="tag">cached</span>}
        {card.private_mode_used && <span className="tag">private TEE</span>}
      </footer>
    </article>
  );
}
