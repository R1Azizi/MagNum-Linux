import React, { useState } from 'react';
import { 
  ArrowLeft, 
  ArrowRight,
  Search, 
  Settings as GeneralIcon, 
  Palette, 
  Cpu, 
  Globe, 
  Code, 
  BookOpen, 

  ExternalLink,
  Bot,
  Plug
} from 'lucide-react';
import { Language, translations } from '../../i18n/translations';
import { isAndroid } from '../../utils/platform';
import { alertDialog } from '../modals/AppDialog';
import { NethersLogo } from '../shared/NethersLogo';
import { ModelsSettings } from './ModelsSettings';
import { ProviderId } from '../shared/ProviderLogo';

interface SettingsViewProps {
  defaultProvider: ProviderId;
  onDefaultProviderChange: (p: ProviderId) => void;
  geminiThinking?: 'low' | 'medium' | 'high';
  onGeminiThinkingChange?: (level: 'low' | 'medium' | 'high') => void;
  chatgptThink?: boolean;
  onChatgptThinkChange?: (enabled: boolean) => void;
  currentLang: Language;
  onLanguageChange: (lang: Language) => void;
  currentTheme: 'dark' | 'light';
  onThemeChange: (theme: 'dark' | 'light') => void;
  isDeepThink: boolean;
  onDeepThinkChange: (enabled: boolean) => void;
  autoApplyPatch: boolean;
  onToggleAutoPatch: () => void;
  requireCommandApproval: boolean;
  onToggleCommandApproval: () => void;
  onClose: () => void;
  onRunDiagnostic: () => void;
  diagnosticResult?: any;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  defaultProvider,
  onDefaultProviderChange,
  geminiThinking,
  onGeminiThinkingChange,
  chatgptThink = true,
  onChatgptThinkChange,
  currentLang,
  onLanguageChange,
  currentTheme,
  onThemeChange,
  isDeepThink,
  onDeepThinkChange,
  autoApplyPatch,
  onToggleAutoPatch,
  requireCommandApproval,
  onToggleCommandApproval,
  onClose,
  onRunDiagnostic,
  diagnosticResult
}) => {
  const [activeCategory, setActiveCategory] = useState<'browser' | 'general' | 'appearance' | 'models' | 'agents' | 'integrations'>('browser');
  const [searchQuery, setSearchQuery] = useState('');
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches);
  React.useEffect(() => {
    const q = window.matchMedia('(max-width: 760px)');
    const on = () => setNarrow(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  const compact = isAndroid || narrow;
  
  const [browserProtection, setBrowserProtection] = useState(false);
  const [openLocalhost, setOpenLocalhost] = useState(true);
  const [webSearchEnabled, setWebSearchEnabled] = useState(true);
  const [httpMode, setHttpMode] = useState('HTTP/2');

  const t = translations[currentLang];

  return (
    <div
      dir={currentLang === 'fa' ? 'rtl' : 'ltr'}
      style={{
      display: 'flex',
      flexDirection: compact ? 'column' : 'row',
      height: '100%',
      width: '100%',
      background: 'var(--bg-primary)',
      color: 'var(--text-main)',
      overflow: 'hidden'
    }}>
      
      <aside style={{
        width: compact ? '100%' : '260px',
        minWidth: compact ? 0 : '260px',
        maxHeight: compact ? '45vh' : undefined,
        borderInlineEnd: compact ? 'none' : '1px solid var(--border-subtle)',
        borderBottom: compact ? '1px solid var(--border-subtle)' : 'none',
        background: 'var(--bg-topbar)',
        display: 'flex',
        flexDirection: 'column',
        padding: '12px 10px',
        gap: '12px',
        flexShrink: 0
      }}>
        <button
          onClick={onClose}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--text-main)',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontSize: '12px',
            fontWeight: 600,
            cursor: 'pointer',
            padding: '6px 8px',
            borderRadius: '6px'
          }}
          className="hover-bright"
        >
          {currentLang === 'fa' ? <ArrowRight size={14} /> : <ArrowLeft size={14} />}
          <span>{t.back}</span>
        </button>

        <div style={{
          background: 'rgba(255,255,255,0.04)',
          border: '1px solid var(--border-subtle)',
          borderRadius: '8px',
          padding: '6px 10px',
          display: 'flex',
          alignItems: 'center',
          gap: '8px'
        }}>
          <Search size={13} color="var(--text-dim)" />
          <input 
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t.searchSettings}
            style={{
              background: 'transparent',
              border: 'none',
              outline: 'none',
              color: 'var(--text-main)',
              fontSize: '12px',
              width: '100%'
            }}
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', flex: 1, overflowY: 'auto' }}>
          
          <div 
            onClick={() => setActiveCategory('general')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'general' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'general' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <GeneralIcon size={14} />
            <span>{t.general}</span>
          </div>

          <div 
            onClick={() => setActiveCategory('appearance')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'appearance' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'appearance' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <Palette size={14} />
            <span>{t.appearance}</span>
          </div>

          <div 
            onClick={() => setActiveCategory('models')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'models' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'models' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <Cpu size={14} />
            <span>{t.models}</span>
          </div>

          <div
            onClick={() => setActiveCategory('agents')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'agents' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'agents' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <Bot size={14} />
            <span>{t.agents}</span>
          </div>

          <div
            onClick={() => setActiveCategory('integrations')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'integrations' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'integrations' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <Plug size={14} />
            <span>Integrations (MCP)</span>
          </div>

          <div 
            onClick={() => setActiveCategory('browser')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              background: activeCategory === 'browser' ? 'rgba(255,255,255,0.08)' : 'transparent',
              color: activeCategory === 'browser' ? 'var(--text-main)' : 'var(--text-muted)'
            }}
          >
            <Globe size={14} />
            <span>{t.browserNetwork}</span>
          </div>

          <div 
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 10px',
              borderRadius: '6px',
              color: 'var(--text-dim)',
              fontSize: '12px'
            }}
          >
            <Code size={14} />
            <span>{t.codeIntelligence}</span>
          </div>

          <div 
            onClick={() => alertDialog({ title: t.docs, message: t.docsInfo })}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: '6px',
              color: 'var(--text-dim)',
              fontSize: '12px',
              cursor: 'pointer'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <BookOpen size={14} />
              <span>{t.docs}</span>
            </div>
            <ExternalLink size={11} />
          </div>

        </div>

        <div style={{ paddingTop: '10px', borderTop: '1px solid var(--border-subtle)' }}>
          <div
            className="hover-bright"
            onClick={() => {
              import('@tauri-apps/plugin-opener')
                .then(m => m.openUrl('https://nethersgames.com'))
                .catch(() => window.open('https://nethersgames.com', '_blank'));
            }}
            title={t.nethersTitle}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              cursor: 'pointer',
              padding: '2px 4px',
              borderRadius: 8
            }}
          >
            <div style={{
              width: 24,
              height: 24,
              borderRadius: '50%',
              flexShrink: 0,
              background: 'var(--accent-green-dim)',
              color: 'var(--accent-green)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}>
              <NethersLogo size={14} />
            </div>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent-green)' }}>
              NethersGames
            </span>
          </div>
        </div>
      </aside>

      <main style={{
        flex: 1,
        minWidth: 0,
        overflowY: 'auto',
        padding: compact ? '16px' : '30px 48px',
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? '16px' : '24px',
        width: '100%',
        maxWidth: compact ? '100%' : '850px'
      }}>
        
        {activeCategory === 'browser' && (
          <>
            <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{t.browserNetwork}</h2>

            {diagnosticResult && (
              <div dir={currentLang === 'fa' ? 'rtl' : 'ltr'} style={{ padding: '10px 14px', borderRadius: 8, border: `1px solid ${diagnosticResult.ok ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)'}`, background: diagnosticResult.ok ? 'var(--accent-green-dim)' : 'var(--diff-del)', color: diagnosticResult.ok ? 'var(--diff-add-text)' : 'var(--diff-del-text)', fontSize: 12, lineHeight: 1.7 }}>
                {diagnosticResult.message}
              </div>
            )}

            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '10px',
              overflow: 'hidden'
            }}>
              <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)' }}>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.browserAutomation}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.browserAutomationDesc}</div>
                </div>
                <div style={{ background: 'rgba(255,255,255,0.06)', padding: '4px 10px', borderRadius: '6px', fontSize: '12px', border: '1px solid var(--border-subtle)' }}>
                  {t.browserModeLabel}
                </div>
              </div>

              <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)' }}>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.browserProtection}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.browserProtectionDesc}</div>
                </div>
                <input 
                  type="checkbox" 
                  checked={browserProtection} 
                  onChange={(e) => setBrowserProtection(e.target.checked)}
                  style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }} 
                />
              </div>

              <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)' }}>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.openLocalLinks}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.openLocalLinksDesc}</div>
                </div>
                <input 
                  type="checkbox" 
                  checked={openLocalhost} 
                  onChange={(e) => setOpenLocalhost(e.target.checked)}
                  style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }} 
                />
              </div>

              <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.openWebLinks}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.openWebLinksDesc}</div>
                </div>
                <input 
                  type="checkbox" 
                  checked={webSearchEnabled} 
                  onChange={(e) => setWebSearchEnabled(e.target.checked)}
                  style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }} 
                />
              </div>
            </div>

            <div style={{ marginTop: '8px' }}>
              <div style={{ fontSize: '12px', color: 'var(--text-dim)', fontWeight: 600, marginBottom: '8px' }}>{t.network}</div>
              
              <div style={{
background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '10px',
                overflow: 'hidden'
              }}>
                <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.httpMode}</div>
                    <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.httpModeDesc}</div>
                  </div>
                  <select 
                    value={httpMode}
                    onChange={(e) => setHttpMode(e.target.value)}
                    style={{ background: 'rgba(255,255,255,0.06)', color: 'var(--text-main)', border: '1px solid var(--border-subtle)', borderRadius: '6px', padding: '4px 8px', fontSize: '12px', outline: 'none' }}
                  >
                    <option value="HTTP/2">HTTP/2</option>
                    <option value="HTTP/1.1">HTTP/1.1</option>
                  </select>
                </div>

                <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.runDiagnostic}</div>
                    <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.diagnosticDesc}</div>
                  </div>
                  <button
                    onClick={onRunDiagnostic}
                    style={{
                      background: 'rgba(255,255,255,0.08)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-main)',
                      padding: '6px 14px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                    className="hover-bright"
                  >
                    {t.runDiagnosticBtn}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {activeCategory === 'general' && (
          <>
            <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{t.general}</h2>

            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '10px',
              overflow: 'hidden'
            }}>
              <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)' }}>
                <div style={{ maxWidth: '480px' }}>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.languageSetting}</div>
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '4px', lineHeight: '1.5' }}>
                    {t.languageSettingDesc}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    onClick={() => onLanguageChange('en')}
                    style={{
                      background: currentLang === 'en' ? 'var(--accent-green)' : 'rgba(255,255,255,0.06)',
                      color: currentLang === 'en' ? 'var(--on-accent)' : 'var(--text-main)',
                      fontWeight: 600,
                      border: 'none',
                      borderRadius: '6px',
                      padding: '6px 14px',
                      fontSize: '12px',
                      cursor: 'pointer'
                    }}
                  >
                    English
                  </button>
                  <button
                    onClick={() => onLanguageChange('fa')}
                    style={{
                      background: currentLang === 'fa' ? 'var(--accent-green)' : 'rgba(255,255,255,0.06)',
                      color: currentLang === 'fa' ? 'var(--on-accent)' : 'var(--text-main)',
                      fontWeight: 600,
                      border: 'none',
                      borderRadius: '6px',
                      padding: '6px 14px',
                      fontSize: '12px',
                      cursor: 'pointer'
                    }}
                  >
                    فارسی
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

{activeCategory === 'agents' && (
  <>
    <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{t.agents}</h2>
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: '10px', overflow: 'hidden' }}>
      <div style={{ padding: '16px', borderBottom: '1px solid var(--border-subtle)' }}>
        <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>{t.agentsDesc}</div>
      </div>
      <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.autoPatchSetting}</div>
          <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.autoPatchDesc}</div>
        </div>
        <input
          type="checkbox"
          checked={autoApplyPatch}
          onChange={onToggleAutoPatch}
          style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }}
        />
      </div>
      <div style={{ padding: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid var(--border-subtle)' }}>
        <div>
          <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.autoRunSetting}</div>
          <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.autoRunDesc}</div>
        </div>
        <input
          type="checkbox"
          checked={!requireCommandApproval}
          onChange={onToggleCommandApproval}
          style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }}
        />
      </div>
      <div style={{ padding: '12px 16px', borderTop: '1px solid var(--border-subtle)', fontSize: '11.5px', color: 'var(--text-dim)', lineHeight: 1.7 }}>
        {t.agentsScopeNote}
      </div>
    </div>
  </>
)}

{activeCategory === 'appearance' && (
  <>
    <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{t.appearance}</h2>
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: '10px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div>
        <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.themeSetting}</div>
        <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.themeSettingDesc}</div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px' }}>
        <div onClick={() => onThemeChange('dark')} style={{ padding: '12px', borderRadius: '10px', border: currentTheme === 'dark' ? '2px solid var(--accent-green)' : '1px solid var(--border-subtle)', background: '#0a0b0e', cursor: 'pointer' }}>
          <div style={{ height: '56px', background: '#14171d', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.08)', borderLeft: '3px solid #10b981', marginBottom: '8px', display: 'flex', alignItems: 'center', padding: '0 10px', gap: '6px' }}>
            <span style={{ width: '60%', height: '8px', borderRadius: '4px', background: 'rgba(255,255,255,0.12)' }} />
            <span style={{ width: '20%', height: '8px', borderRadius: '4px', background: 'rgba(16,185,129,0.5)' }} />
          </div>
          <div style={{ fontSize: '12px', fontWeight: 600, color: '#f3f4f6' }}>{t.themeDarkTitle}</div>
          <div style={{ fontSize: '10.5px', color: '#9ca3af', marginTop: '2px' }}>{t.themeDarkDesc}</div>
        </div>
        <div onClick={() => onThemeChange('light')} style={{ padding: '12px', borderRadius: '10px', border: currentTheme === 'light' ? '2px solid var(--accent-green)' : '1px solid var(--border-subtle)', background: '#ffffff', cursor: 'pointer' }}>
          <div style={{ height: '56px', background: '#f1f5f3', borderRadius: '6px', border: '1px solid rgba(15,23,20,0.1)', borderLeft: '3px solid #059669', marginBottom: '8px', display: 'flex', alignItems: 'center', padding: '0 10px', gap: '6px' }}>
            <span style={{ width: '60%', height: '8px', borderRadius: '4px', background: 'rgba(15,23,20,0.12)' }} />
            <span style={{ width: '20%', height: '8px', borderRadius: '4px', background: 'rgba(5,150,105,0.45)' }} />
          </div>
          <div style={{ fontSize: '12px', fontWeight: 600, color: '#111827' }}>{t.themeLightTitle}</div>
          <div style={{ fontSize: '10.5px', color: '#4b5563', marginTop: '2px' }}>{t.themeLightDesc}</div>
        </div>
      </div>
    </div>
  </>
)}

        {activeCategory === 'integrations' && (
          <>
            <h2 style={{ fontSize: '18px', fontWeight: 700 }}>Integrations (MCP)</h2>
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: '10px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600 }}>Model Context Protocol Server</div>
                <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '4px', lineHeight: '1.6' }}>
                  Connect MagNum as an MCP tool provider to Zed, Cursor, VSCode (Cline / Roo / Continue), Claude Desktop and any MCP-aware agent. Copy the snippet below into the target editor's config.
                </div>
              </div>
              <div style={{ fontSize: '12px', fontWeight: 600 }}>Zed / Cursor / Claude Desktop / Cline</div>
              <pre style={{ background: 'rgba(0,0,0,0.35)', border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '12px', fontSize: '11.5px', color: 'var(--text-main)', overflowX: 'auto', lineHeight: 1.6 }}>{`{
  "command": "node",
  "args": [
    "<MAGNUM_DIR>/src-tauri/resources/backend/mcp-server.js",
    "--workspace",
    "<YOUR_PROJECT_PATH>"
  ]
}`}</pre>
              <div style={{ fontSize: '12px', color: 'var(--text-dim)', lineHeight: 1.6 }}>
                Step 1: open your workspace in MagNum so the path is known.<br />
                Step 2: paste this snippet into the editor's MCP config.<br />
                Step 3: restart the editor — MagNum tools appear under the agent panel.
              </div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginTop: '4px' }}>HTTP / JSON-RPC (Streamable)</div>
              <pre style={{ background: 'rgba(0,0,0,0.35)', border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '12px', fontSize: '11.5px', color: 'var(--text-main)', overflowX: 'auto', lineHeight: 1.6 }}>{`POST http://127.0.0.1:<PORT>/mcp
Content-Type: application/json

{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }`}</pre>
              <div style={{ fontSize: '11.5px', color: 'var(--text-dim)' }}>Discovery: GET <code>/mcp/info</code> — returns workspace, tool count and tool list.</div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginTop: '4px' }}>OpenAI-compatible API (Phase 3)</div>
              <pre style={{ background: 'rgba(0,0,0,0.35)', border: '1px solid var(--border-subtle)', borderRadius: '8px', padding: '12px', fontSize: '11.5px', color: 'var(--text-main)', overflowX: 'auto', lineHeight: 1.6 }}>{`GET  /v1/models
POST /v1/chat/completions   # native OpenAI tool_calls

# legacy text shortcut:
TOOL_CALL:<tool_name>\n<json-args>`}</pre>
              <div style={{ fontSize: '11.5px', color: 'var(--text-dim)' }}>Supports native OpenAI <code>tools</code> / <code>tool_calls</code> (works with any OpenAI SDK, Goddot, Continue).</div>
              <div style={{ fontSize: '11.5px', color: 'var(--text-dim)', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
                Tools exposed: read_files, read_file_range, patch_file, patch_batch, create_file, execute_command, list_dir, search_code, get_project_tree.
              </div>
            </div>
          </>
        )}

        {activeCategory === 'models' && (
          <ModelsSettings
            lang={currentLang}
            defaultProvider={defaultProvider}
            onDefaultProviderChange={onDefaultProviderChange}
            deepThink={isDeepThink}
            onDeepThinkChange={onDeepThinkChange}
            geminiThinking={geminiThinking || 'medium'}
            onGeminiThinkingChange={(lv) => onGeminiThinkingChange && onGeminiThinkingChange(lv)}
            chatgptThink={chatgptThink !== false}
            onChatgptThinkChange={(en) => onChatgptThinkChange && onChatgptThinkChange(en)}
          />
        )}

        {/*
            <h2 style={{ fontSize: '18px', fontWeight: 700 }}>{t.models}</h2>

            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '10px',
              padding: '16px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px'
            }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600 }}>{t.activeModels}</div>
                <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.activeModelsDesc}</div>
              </div>

              <div style={{
                padding: '14px',
                background: 'rgba(16, 185, 129, 0.05)',
                border: '1px solid rgba(16, 185, 129, 0.3)',
                borderRadius: '8px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent-green)' }}>DeepSeek 4.1 Flash</span>
                    <span style={{ background: 'var(--accent-green)', color: 'var(--on-accent)', fontSize: '9px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px' }}>DEFAULT</span>
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Ultra-low latency autonomous code engineering & fast tool calling.
                  </div>
                </div>
                <Check size={16} color="var(--accent-green)" />
              </div>

              <div style={{ padding:'14px', background:'rgba(16,163,127,0.05)', border:'1px solid rgba(16,163,127,0.3)', borderRadius:8, display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <div>
                  <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                    <span style={{ fontSize:13, fontWeight:700, color:'#10a37f' }}>ChatGPT (OpenAI)</span>
                    <span style={{ background:'#10a37f', color:'#fff', fontSize:9, fontWeight:800, padding:'2px 6px', borderRadius:4 }}>WEB</span>
                  </div>
                  <div style={{ fontSize:11, color:'var(--text-muted)', marginTop:4 }}>
                    Autonomous engineering via your own ChatGPT account — Think levels supported.
                  </div>
                </div>
                {provider === 'chatgpt' && <Check size={16} color="#10a37f" />}
              </div>

              {provider === 'deepseek' ? (
                <div style={{
                  padding: '14px',
                  background: 'rgba(255, 255, 255, 0.02)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center'
                }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 700 }}>DeepThink (Reasoning Mode)</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>
                      Deep reasoning & complex chain-of-thought analysis, powered by DeepSeek 4.1 Flash.
                    </div>
                  </div>
                  <input 
                    type="checkbox" 
                    checked={isDeepThink} 
                    onChange={onToggleDeepThink}
                    style={{ width: '16px', height: '16px', accentColor: 'var(--accent-green)', cursor: 'pointer' }} 
                  />
                </div>
              ) : provider === 'gemini' ? (
                <div style={{ padding: '14px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--border-subtle)', borderRadius: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 700 }}>{t.thinkingLevelSetting}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>{t.thinkingLevelDesc}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {(['low', 'medium', 'high'] as const).map(lv => (
                      <button key={lv} onClick={() => onGeminiThinkingChange && onGeminiThinkingChange(lv)}
                        style={{
                          background: (geminiThinking || 'medium') === lv ? 'var(--accent-green)' : 'rgba(255,255,255,0.06)',
                          color: (geminiThinking || 'medium') === lv ? 'var(--on-accent)' : 'var(--text-main)',
                          fontWeight: 600, border: 'none', borderRadius: 6, padding: '6px 12px',
                          fontSize: 12, cursor: 'pointer', textTransform: 'capitalize'
                        }}>
                        {lv}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div style={{ padding: '14px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--border-subtle)', borderRadius: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 700 }}>{t.thinkChatgptSetting}</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '4px' }}>{t.thinkChatgptDesc}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={chatgptThink !== false}
                    onChange={(e) => onChatgptThinkChange && onChatgptThinkChange(e.target.checked)}
                    style={{ width: '16px', height: '16px', accentColor: '#10a37f', cursor: 'pointer' }}
                  />
                </div>
              )}

            </div>
          </>
        */}

      </main>
    </div>
  );
};
