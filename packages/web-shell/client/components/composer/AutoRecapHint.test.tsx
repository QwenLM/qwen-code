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

it('keeps the recap when only a longer suggestion starts with it', () => {
  const inline = render('Run tests', 'Run tests now');
  expect(inline).toContain('回顾: Run tests');
  expect(inline).toContain('下一步见输入框');

  const list = render('Run tests', null, ['Run tests now']);
  expect(list).toContain('回顾: Run tests');
  expect(list).toContain('下一步见回复下方');
});

it('keeps the recap when the recap is longer than a matching suggestion', () => {
  const inline = render('Run tests now', 'Run tests');
  expect(inline).toContain('回顾: Run tests now');
  expect(inline).toContain('下一步见输入框');

  const list = render('Run tests now', null, ['Run tests']);
  expect(list).toContain('回顾: Run tests now');
  expect(list).toContain('下一步见回复下方');
});

it('deduplicates a normalized list match', () => {
  const hint = render('Check café', null, ['Check  cafe\u0301']);
  expect(hint).not.toContain('回顾: Check café');
  expect(hint).not.toContain('Check');
  expect(hint).toContain('下一步见回复下方');
});

it('deduplicates a matching suggestion outside the first list position', () => {
  const hint = render('Review changes', null, ['Run tests', 'Review changes']);
  expect(hint).not.toContain('回顾: Review changes');
  expect(hint).not.toContain('Review changes');
  expect(hint).toContain('下一步见回复下方');
});

it('points at the composer when the recap matches the inline option beside a list', () => {
  const hint = render('Run tests', 'Run tests', ['Review changes']);
  expect(hint).not.toContain('回顾: Run tests');
  expect(hint).toContain('下一步见输入框');
});
