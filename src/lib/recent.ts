/**
 * 최근에 쓴 의성어·소재·효과(이 브라우저에만 기억). 저장이 막힌 환경에서는 그냥 빈 목록이다.
 */

const MAX = 16;

export type RecentKind = 'sfx' | 'mat' | 'fx';

const key = (k: RecentKind) => `wls-recent-${k}`;

export function getRecent(kind: RecentKind): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(kind)) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export function pushRecent(kind: RecentKind, value: string): string[] {
  const next = [value, ...getRecent(kind).filter((x) => x !== value)].slice(0, MAX);
  try {
    localStorage.setItem(key(kind), JSON.stringify(next));
  } catch {
    /* 저장 못 해도 이번 화면에서는 쓴다 */
  }
  return next;
}
