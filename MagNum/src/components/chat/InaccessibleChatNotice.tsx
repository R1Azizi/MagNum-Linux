import { AlertCircle, Loader } from 'lucide-react';
import { translations, type Language } from '../../i18n/translations';

interface Props {
  lang: Language;
  status: string;
  message: string;
  busy: boolean;
  onRetry: () => void;
  onAccount: () => void;
  onNewChat: () => void;
}

export function InaccessibleChatNotice({ lang, status, message, busy, onRetry, onAccount, onNewChat }: Props) {
  const t = translations[lang];
  const checking = status === 'checking';
  return (
    <section className="mg-access-notice" data-access={status} role="status" dir={lang === 'fa' ? 'rtl' : 'ltr'}>
      {checking ? <Loader size={16} /> : <AlertCircle size={16} />}
      <span>{message}</span>
      {!checking && <>
        <button type="button" disabled={busy} onClick={onRetry}>{status === 'disconnected' ? t.reconnect : t.checkAgain}</button>
        {['missing', 'denied', 'sign_in'].includes(status) &&
          <button type="button" disabled={busy} onClick={onAccount}>{status === 'sign_in' ? t.signInAction : t.switchAccount}</button>}
        <button type="button" disabled={busy} onClick={onNewChat}>{t.startNewChat}</button>
      </>}
    </section>
  );
}
