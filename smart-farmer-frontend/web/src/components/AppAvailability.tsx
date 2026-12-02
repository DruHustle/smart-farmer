import { appStoreListings } from "./app-store-listings";
import "./app-availability.css";

export function AppAvailability({heading, comingSoon}: {heading: string; comingSoon: string}) {
  const pending = appStoreListings.filter(listing => !listing.url);
  return (
    <section id="mobile-apps" className="app-availability" aria-labelledby="mobile-apps-title">
      <div className="app-availability-heading">
        <h2 id="mobile-apps-title">{heading}</h2>
        {pending.length > 0 && <p>{comingSoon} · {pending.map(listing => listing.store).join(' / ')}</p>}
      </div>
      <ul>
        {appStoreListings.map(({platform, device, store, url}) => {
          const content = <><svg width="28" height="32" viewBox="0 0 28 32" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            {platform === 'ios' && <rect x="2" y="3" width="17" height="24" rx="2.5"/>}
            <rect x={platform === 'ios' ? 12 : 6} y="7" width="14" height="22" rx="2.5" fill="var(--paper)"/><path d={platform === 'ios' ? 'M17 25h4' : 'M11 25h4'}/>
          </svg><span><strong>{device}</strong><small>{store}</small></span></>;
          return <li key={platform}>{url
            ? <a href={url} aria-label={`${device} · ${store}`}>{content}</a>
            : <div className="app-platform">{content}</div>}</li>;
        })}
      </ul>
    </section>
  );
}
