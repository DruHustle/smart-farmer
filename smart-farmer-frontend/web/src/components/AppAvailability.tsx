import { appStoreListings } from "./app-store-listings";
import "./app-availability.css";

export function AppAvailability({ heading }: { heading: string }) {
  const published = appStoreListings.filter(listing => listing.url);
  if (!published.length) return null;
  return (
    <nav className="app-availability" aria-label={heading}>
      {published.map(({ platform, device, store, url }) => (
        <a key={platform} href={url!}>{device} · {store}</a>
      ))}
    </nav>
  );
}
