import type { EventBus, InvestigationEvent } from './eventbus';

/**
 * The console presenter: a single bus subscriber that renders the live
 * investigation to STDOUT. The engine emits domain events; this turns them into
 * an ordered, human-readable, real-time stream — including token-by-token LLM
 * narration. The Phase-5 SSE endpoint is a *second* subscriber on the same bus,
 * so the engine never changes when the browser arrives.
 */

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR;
function c(code: string, s: string): string {
  return useColor ? `\x1b[${code}m${s}\x1b[0m` : s;
}
const dim = (s: string) => c('2', s);
const bold = (s: string) => c('1', s);
const red = (s: string) => c('31', s);
const green = (s: string) => c('32', s);
const yellow = (s: string) => c('33', s);
const blue = (s: string) => c('34', s);
const magenta = (s: string) => c('35', s);
const cyan = (s: string) => c('36', s);

function out(s: string): void {
  process.stdout.write(s);
}

function clock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return dim(`${hh}:${mm}:${ss}`);
}

export function attachConsolePresenter(bus: EventBus): () => void {
  let streaming = false; // mid LLM token stream (no newline yet)

  function endStream(): void {
    if (streaming) {
      out('\n');
      streaming = false;
    }
  }

  return bus.on((e: InvestigationEvent) => {
    switch (e.type) {
      case 'investigation.queued':
        out(`${clock(e.ts)} ${dim('queued')}     ${e.selector}\n`);
        break;

      case 'investigation.started':
        endStream();
        out(
          `\n${clock(e.ts)} ${bold(magenta('● GOD’S EYE'))} investigating ` +
            `${bold(e.selector)} ${dim(`(${e.selectorType})`)}\n`,
        );
        break;

      case 'source.started':
        endStream();
        out(
          `${clock(e.ts)} ${blue('▸ source')}   ${bold(e.source)} ` +
            `${dim(`← ${e.obsType}:${truncate(e.value, 48)}`)}\n`,
        );
        break;

      case 'observation.found': {
        endStream();
        const conf = confColor(e.confidence)(`${(e.confidence * 100).toFixed(0)}%`);
        const flag = e.manualReview ? yellow(' ⚑review') : '';
        out(
          `${clock(e.ts)}   ${green('•')} ${cyan(e.field)} ` +
            `${truncate(e.value, 64)} ${dim(`[${e.source} ${conf}]`)}${flag}\n`,
        );
        break;
      }

      case 'source.finished': {
        endStream();
        if (e.status === 'ok') {
          out(
            `${clock(e.ts)} ${green('✓ done')}     ${bold(e.source)} ` +
              `${dim(`(${e.count} observation${e.count === 1 ? '' : 's'})`)}\n`,
          );
        } else {
          out(
            `${clock(e.ts)} ${red('✗ error')}    ${bold(e.source)} ` +
              `${red(e.error ?? 'failed')} ${dim('(isolated — run continues)')}\n`,
          );
        }
        break;
      }

      case 'reasoning.step':
        endStream();
        out(`${clock(e.ts)} ${magenta('🧠 think')}   ${e.text}\n`);
        break;

      case 'reasoning.tool':
        endStream();
        out(
          `${clock(e.ts)} ${magenta('⚙ tool')}    ${bold(e.tool)}` +
            (e.input ? dim(`  ${truncate(JSON.stringify(e.input), 80)}`) : '') +
            '\n',
        );
        break;

      case 'reasoning.delta':
        if (!streaming) {
          out(`${clock(e.ts)} ${magenta('🧠')} `);
          streaming = true;
        }
        out(e.text);
        break;

      case 'correlation.found':
        endStream();
        out(
          `${clock(e.ts)} ${yellow('★ corr')}    ${bold(e.ruleId)} ` +
            `${e.headline}${e.severity ? dim(` [${e.severity}]`) : ''}\n`,
        );
        break;

      case 'investigation.finished':
        endStream();
        out(
          `${clock(e.ts)} ${bold(
            e.status === 'complete' ? green('■ complete') : red('■ ' + e.status),
          )}\n\n`,
        );
        break;

      case 'error':
        endStream();
        out(`${clock(e.ts)} ${red('‼ ERROR')}   ${dim(e.scope)} ${red(e.message)}\n`);
        break;
    }
  });
}

function confColor(conf: number): (s: string) => string {
  if (conf >= 0.75) return green;
  if (conf >= 0.4) return yellow;
  return red;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + '…';
}
