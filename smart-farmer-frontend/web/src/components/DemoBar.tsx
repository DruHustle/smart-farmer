import type {Words} from '../locales';
import {signInAddress, type Page} from '../lib/destination';
import {useFarm} from '../context';
import {Icon} from './ui';

/**
 * Always visible in the open demo: what this is, the way back and the way to sign in. Both ways out
 * are page loads, so nothing of the demo is left when a real session starts.
 */
export function DemoBar({t, page, notice, onDismiss}: {t: Words; page: Page; notice: string; onDismiss: () => void}) {
  return <div className="demo-bar" role="region" aria-label={t.demoLine}>
    <a className="demo-leave" href="/" title={t.demoLeave}><Icon name="back" size={18}/><span>{t.demoLeave}</span></a>
    <strong>{t.demoLine}</strong>
    <a className="demo-signin" href={signInAddress(page)}>{t.signIn}</a>
    {notice && <div className="demo-notice" role="status">
      <span>{notice}{notice.includes(t.demo_account_required) && <> <a href={signInAddress(page)}>{t.signIn}</a></>}</span>
      <button type="button" className="icon-button" aria-label={t.close} onClick={onDismiss}><Icon name="close" size={16}/></button>
    </div>}
  </div>;
}

/** Why a form was refused, shown inside it. What needs an account comes with the way to sign in. */
export function FormProblem({text}: {text: string}) {
  const {t, demo} = useFarm();
  return demo && text === t.demo_account_required ? <div role="alert"><DemoLimit text={text}/></div> : <p className="notice error" role="alert">{text}</p>;
}

/** One sentence in place of a control that only an account has. */
export function DemoLimit({text}: {text: string}) {
  const {t} = useFarm();
  return <p className="demo-limit">{text} <a href={signInAddress('today')}>{t.signIn}</a></p>;
}
