import type pg from 'pg';

const OBJECT_IN_USE = '55006';
// 시험이 만든 데이터베이스를 지운다. pool.end()가 끝나도 서버 쪽 세션은 잠시 남으므로 없어질 때까지 다시 지운다.
// WITH (FORCE)는 쓰지 않는다. 닫히는 중인 연결이 FATAL(terminating connection due to administrator command)을 받는데, 그때는
// 풀의 오류 처리기가 이미 떨어져 있어 시험이 가끔 실패한다.
export async function dropDatabase(admin: pg.Pool, name: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); return; } catch (error) {
      if (attempt >= 50 || (error as { code?: string }).code !== OBJECT_IN_USE) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}
