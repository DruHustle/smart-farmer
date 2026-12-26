import {createRoot} from 'react-dom/client';
import {App} from './App';
import {StorePolicies} from './pages/StorePolicies';
import {demoPath, isDemoAddress} from './lib/destination';
import {catalog, readLanguage} from './locales';
import '@fontsource/league-spartan/latin-700.css';
import './style.css';
import './theme.css';
const pathname = location.pathname.replace(/\/$/, '');
const policy = pathname === '/privacy' ? 'privacy' : pathname === '/community-guidelines' ? 'community-guidelines' : null;
const demo = isDemoAddress(location.pathname);
if (policy) document.title = (policy === 'privacy' ? 'Privacy policy' : 'Community guidelines') + ' | Onesa Farmer';
const root = createRoot(document.getElementById('root')!);
if (demo) {
  const language = readLanguage(localStorage.getItem('smart-farmer-language')), t = catalog[language];
  document.documentElement.lang = language;
  document.title = `${t.demoLine} | Onesa Farmer`;
  root.render(<main className="demo-opening"><p role="status">{t.demoOpening}</p></main>);
  // The sample farm is a separate file: the first page and signed-in farms never load it.
  void import('./demo/demo').then(({openDemo}) => root.render(<App demo={openDemo(language)}/>)).catch(() => root.render(
    <main className="demo-opening"><p role="alert">{t.demoFailed}</p><p><a href={demoPath}>{t.retry}</a> · <a href="/">{t.demoLeave}</a></p></main>));
} else root.render(policy ? <StorePolicies policy={policy}/> : <App/>);
if (!policy && !demo && 'serviceWorker' in navigator && import.meta.env.PROD) {
  const register = () => {void navigator.serviceWorker.register('/sw.js').catch(error => {console.warn('Onesa Farmer offline shell registration failed', error);});};
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, {once: true});
  window.addEventListener('online', register);
}
