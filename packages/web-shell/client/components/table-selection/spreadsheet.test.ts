// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { focusMountedCell } from './spreadsheet';

describe('focusMountedCell', () => {
  let scroller: HTMLDivElement | undefined;

  afterEach(() => {
    scroller?.remove();
    scroller = undefined;
  });

  function mountCell() {
    scroller = document.createElement('div');
    scroller.innerHTML = `
      <table>
        <thead><tr><th></th><th></th></tr></thead>
        <tbody>
          <tr data-index="2">
            <th scope="row">3</th>
            <td data-col="4" tabindex="-1">value</td>
          </tr>
        </tbody>
      </table>`;
    document.body.append(scroller);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
    Object.defineProperties(scroller, {
      clientLeft: { configurable: true, value: 0 },
      clientTop: { configurable: true, value: 0 },
      clientWidth: { configurable: true, value: 300 },
      clientHeight: { configurable: true, value: 200 },
    });
    scroller.querySelector('thead')!.getBoundingClientRect = () =>
      new DOMRect(0, 0, 300, 30);
    scroller.querySelector('tbody th')!.getBoundingClientRect = () =>
      new DOMRect(0, 0, 40, 29);
    const cell = scroller.querySelector<HTMLTableCellElement>('td')!;
    cell.getBoundingClientRect = () => new DOMRect(310, 190, 100, 40);
    return cell;
  }

  it('focuses a mounted cell and reveals it horizontally without moving vertically in horizontal mode', () => {
    const cell = mountCell();
    const pending = { current: { row: 2, col: 4 } };

    focusMountedCell(scroller!, pending, 'horizontal');

    expect(document.activeElement).toBe(cell);
    expect(pending.current).toBeNull();
    expect(scroller!.scrollLeft).toBe(110);
    expect(scroller!.scrollTop).toBe(0);
  });

  it('also reveals the cell vertically when both axes are requested', () => {
    mountCell();
    const pending = { current: { row: 2, col: 4 } };

    focusMountedCell(scroller!, pending, 'both');

    expect(scroller!.scrollLeft).toBe(110);
    expect(scroller!.scrollTop).toBe(30);
  });
});
