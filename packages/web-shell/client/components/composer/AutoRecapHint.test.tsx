import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { AutoRecapHint } from './AutoRecapHint';
import { DaemonAutoRecapHint } from './DaemonAutoRecapHint';

it('renders a shared recap with just the original props', () => {
  const hint = renderToStaticMarkup(
    <I18nProvider language="en">
      <AutoRecapHint recap="Managed progress" onDismiss={() => {}} />
    </I18nProvider>,
  );
  expect(hint).toContain('Managed progress');
  expect(hint).toContain('aria-label="Dismiss recap"');
  expect(hint).not.toContain('Next step');
});

function render(
  recap: string | null,
  inline: string | null,
  suggestions: string[] = [],
) {
  return renderToStaticMarkup(
    <I18nProvider language="zh-CN">
      <DaemonAutoRecapHint
        recap={recap}
        inline={inline}
        suggestions={suggestions}
        onDismiss={() => {}}
      />
    </I18nProvider>,
  );
}

it('does not turn suggestions into a recap or add actions', () => {
  expect(render(null, 'Next')).toBe('');
  expect(render('Done', '  ')).not.toContain('下一步');
  const hint = render('Done', 'Run tests');
  expect(hint).toContain('Done');
  expect(hint).toContain('下一步见输入框');
  expect(hint).not.toContain('Run tests');
  expect(hint.match(/<button/g)?.length).toBe(
    render('Done', null).match(/<button/g)?.length,
  );
  expect(render('Done', null, ['Done'])).toContain('下一步见回复下方');
});

it('deduplicates only a complete normalized match', () => {
  expect(render('Check café', 'Check  cafe\u0301')).not.toContain('Check');
  const hint = render('Done. Check café', null, ['Check café']);
  expect(hint).toContain('Done. Check café');
  expect(hint).toContain('下一步见回复下方');
});
