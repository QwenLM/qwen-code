import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../../styles/globals.css';
import { Button } from '../../components/ui/button';
import { createDaemonRestRequest } from '../../daemon/rest-request';
import { GeneratedUiSurface } from '../../generated-ui/GeneratedUiSurface';
import { useGeneratedUiAnalysis } from '../../generated-ui/use-generated-ui-analysis';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';

const baseUrl = `http://127.0.0.1:${Number(new URLSearchParams(location.search).get('port'))}`;
const request = createDaemonRestRequest(location.origin);
const dashboard = {
  generatedAt: new Date().toISOString(),
  range: 'week' as const,
  summary: {
    totalTokens: 100,
    inputTokens: 80,
    outputTokens: 20,
    cachedTokens: 40,
    cacheReadRate: 0.5,
    thoughtsTokens: 4,
    requests: 5,
    sessions: 2,
    toolCalls: 3,
    linesAdded: 4,
    linesRemoved: 1,
    privateField: 'hidden',
  },
  models: [{ model: 'private-model' }],
};

function Fixture() {
  const [dark, setDark] = useState(false);
  const { surface, run, close } = useGeneratedUiAnalysis({
    baseUrl,
    request,
    workspace: { id: 'usage', trusted: true, workspaceGeneration: 'first' },
    usage: { range: 'week', dashboard },
  });
  function analyze() {
    void run((data, signal) =>
      fetch('./analysis', {
        method: 'POST',
        body: JSON.stringify(data),
        signal,
      }),
    );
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
              <Button onClick={analyze}>Analyze</Button>
              <Button variant="outline" onClick={() => setDark(!dark)}>
                Theme &amp; language
              </Button>
              <Button variant="outline" onClick={close}>
                Close
              </Button>
            </div>
            {surface && <GeneratedUiSurface {...surface} />}
          </div>
        </main>
      </I18nProvider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
