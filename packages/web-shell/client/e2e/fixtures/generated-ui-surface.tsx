import { useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/globals.css';
import { Button } from '../../components/ui/button';
import { GeneratedUiSurface } from '../../generated-ui/GeneratedUiSurface';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';

type Props = ComponentProps<typeof GeneratedUiSurface>;
const host: NonNullable<Props['host']> = await fetch('./runtime').then(
  (response) => response.json(),
);

function Fixture() {
  const [analysis, setAnalysis] = useState<Props['analysis']>();
  const [dark, setDark] = useState(false);
  const [authorized, setAuthorized] = useState(true);
  async function analyze() {
    const response = await fetch('./analysis').catch(() => null);
    if (!response || response.status === 503) {
      setAnalysis((last) => ({ status: 'unavailable', view: last?.view }));
      return;
    }
    if (!response.ok) {
      setAuthorized(false);
      return;
    }
    const result = await response.json();
    setAnalysis({ status: 'ready', view: { scopeId: host.scopeId, result } });
  }
  return (
    <ThemeProvider value={dark ? 'dark' : 'light'}>
      <I18nProvider language={dark ? 'zh-CN' : 'en'}>
        <main
          data-web-shell-root
          data-web-shell-shadcn
          className={dark ? 'dark' : 'light'}
        >
          <div className="mx-auto min-h-screen max-w-xl space-y-3 bg-background p-4 text-foreground">
            <label>
              Native filter <input className="rounded border p-1" />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void analyze()}>Analyze</Button>
              <Button variant="outline" onClick={() => setDark(!dark)}>
                Theme &amp; language
              </Button>
              <Button variant="outline" onClick={() => setAnalysis(undefined)}>
                Close
              </Button>
            </div>
            {analysis && (
              <GeneratedUiSurface
                host={authorized ? host : null}
                analysis={analysis}
              />
            )}
          </div>
        </main>
      </I18nProvider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
