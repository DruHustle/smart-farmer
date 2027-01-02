import type {Words} from '../locales';
import type {Page} from '../lib/destination';
import {demoPagePath, demoPages} from '../lib/destination';
import {isGuestTab, previewFeatures, type GuestTab} from '../lib/preview';
import {Icon} from './ui';

/**
 * Signed-out feature tour. It is static (no API calls, no farm data).
 * A feature opens in the demo; one the demo does not have hands its page to the caller, which
 * starts sign-in and returns the visitor to that page afterwards. `offers` names the public lists
 * that have something in them; only those can be browsed from here.
 */
export function PublicPreview({t, busy, target, offers, onOpen, onBrowse}: {t: Words; busy: boolean; target: Page | null; offers: readonly GuestTab[]; onOpen: (page: Page) => void; onBrowse: (tab: GuestTab) => void}) {
  const words = t as Record<string, string>;
  return <section id="features" className="public-preview" aria-labelledby="public-preview-title">
    <div className="preview-head">
      <h2 id="public-preview-title">{t.previewTitle}</h2>
      <p>{t.previewIntro}</p>
    </div>
    <ul className="preview-grid">
      {previewFeatures.map(feature => {
        const title = words[feature.title];
        return <li key={feature.page}>
          <article className={`preview-card${feature.page === target ? ' targeted' : ''}`} aria-labelledby={`preview-${feature.page}`}>
            <div className="preview-card-head">
              <span className="preview-icon"><Icon name={feature.icon} size={22}/></span>
              <h3 id={`preview-${feature.page}`}>{title}</h3>
            </div>
            <p>{words[feature.text]}</p>
            {feature.pending && <p className="preview-pending">{words[feature.pending]}</p>}
            <div className="preview-actions">
              {feature.guest && isGuestTab(feature.page) && offers.includes(feature.page) && <button type="button" className="primary preview-browse" aria-label={`${t.guestBrowse}: ${title}`} onClick={() => onBrowse(feature.page as GuestTab)}>{t.guestBrowse}</button>}
              {demoPages.includes(feature.page) ? <a className="secondary preview-open" href={demoPagePath(feature.page)} aria-label={`${t.demoOpenPage}: ${title}`}>
                {t.demoOpenPage}<Icon name="chevron" size={16}/>
              </a> : <button type="button" className="secondary preview-open" disabled={busy} aria-label={`${t.previewOpen}: ${title}`} onClick={() => onOpen(feature.page)}>
                {t.previewOpen}<Icon name="chevron" size={16}/>
              </button>}
            </div>
          </article>
        </li>;
      })}
    </ul>
  </section>;
}
