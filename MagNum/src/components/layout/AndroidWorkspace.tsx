interface Props {
  folder: string;
  runFolder: string;
  differentRunFolder: boolean;
  status: { busy: boolean; message: string };
  onOpen: () => void;
  onClose: () => void;
  onViewFiles: () => void;
  onTerminal: () => void;
}

export function AndroidWorkspace({ folder, runFolder, differentRunFolder, status, onOpen, onClose, onViewFiles, onTerminal }: Props) {
  return <section className="android-workspace" aria-label="Agent workspace">
    <div className="android-workspace-bar">
      <button type="button" className="prompt-chip" onClick={onOpen} disabled={status.busy}>Open folder</button>
      <span className="android-workspace-folder">
        {folder
          ? <button type="button" className="prompt-chip android-workspace-name" onClick={onViewFiles} title={folder} aria-label={`View files in ${folder}`}>{folder}</button>
          : 'Chat only'}
      </span>
      {folder && <button type="button" className="prompt-chip" onClick={onClose} disabled={status.busy} aria-label="Close folder" title="Close folder">×</button>}
      <button type="button" className="prompt-chip" onClick={onTerminal}>Command output</button>
    </div>
    {differentRunFolder && <p role="status">Current run uses {runFolder}.</p>}
    {status.message && <p role="alert">{status.message}</p>}
    {status.busy && <p role="status">Opening folder…</p>}
  </section>;
}
