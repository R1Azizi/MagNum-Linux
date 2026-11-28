import { translations, type Language } from '../../i18n/translations';

interface Props {
  lang: Language;
  folder: string;
  runFolder: string;
  differentRunFolder: boolean;
  status: { busy: boolean; message: string };
  onOpen: () => void;
  onClose: () => void;
  onViewFiles: () => void;
  onTerminal: () => void;
}

export function AndroidWorkspace({ lang, folder, runFolder, differentRunFolder, status, onOpen, onClose, onViewFiles, onTerminal }: Props) {
  const t = translations[lang];
  return <section className="android-workspace" dir={lang === 'fa' ? 'rtl' : 'ltr'} aria-label={t.androidWorkspace}>
    <div className="android-workspace-bar">
      <button type="button" className="prompt-chip" onClick={onOpen} disabled={status.busy}>{t.openFolder}</button>
      <span className="android-workspace-folder">
        {folder
          ? <button type="button" className="prompt-chip android-workspace-name" onClick={onViewFiles} title={folder} aria-label={t.androidViewFiles(folder)} dir="auto">{folder}</button>
          : t.androidChatOnly}
      </span>
      {folder && <button type="button" className="prompt-chip" onClick={onClose} disabled={status.busy} aria-label={t.androidCloseFolder} title={t.androidCloseFolder}>×</button>}
      <button type="button" className="prompt-chip" onClick={onTerminal}>{t.androidCommandOutput}</button>
    </div>
    {differentRunFolder && <p role="status">{t.androidRunFolder(runFolder)}</p>}
    {status.message && <p role="alert" dir="auto">{status.message}</p>}
    {status.busy && <p role="status">{t.androidOpeningFolder}</p>}
  </section>;
}
