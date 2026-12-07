const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Engine = require('../src/Engine');
const C = require('../src/crypto');
const { RecordStore, verifyChain, GENESIS } = require('../src/store');
const { verifyRecord } = require('../src/verify');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'buyin-records-')); }

/** 키 없는 시험 좌석 두 명 — 운영 서버가 SB 를 폴드시키고(시간 초과) 판을 끝낸다 */
function playFoldHand(engine) {
    const { tableId } = engine.call('openTable', {});
    const s = engine.call('startHand', { tableId, handNo: 1, seats: [{ seat: 0, odcId: 'a', stack: 10 }, { seat: 1, odcId: 'b', stack: 10 }], dealer: 0, sb: 0, bb: 1, smallBlind: 1, bigBlind: 2 });
    assert.ok(s.ok, s.error);
    const f = engine.call('act', { handId: s.handId, entry: { k: 'host', seat: 0, q: 0, action: 'FOLD', reason: 'timeout' } });
    assert.ok(f.ok, f.error);
    return { start: s, act: engine.call('finish', { handId: s.handId }) };
}

test('기록 보관소: 엔진 키 → 판 기록이 사슬로 남고, 다시 열어도 끝이 같다', () => {
    const dir = tmpDir();
    const store = new RecordStore(dir);
    const engine = new Engine({ mode: 'dev', allowUnsigned: true, onRecord: (rec, sig) => store.appendHand(rec, sig) });
    store.appendEngineKey(engine.call('info'));
    const { start, act } = playFoldHand(engine);
    assert.ok(act.ok, act.error);
    assert.ok(act.record && act.sig, 'hand closed with a record');

    assert.strictEqual(store.count, 2);
    const entry = store.getHand(start.handId);
    assert.ok(entry, 'hand is in the store');
    assert.strictEqual(entry.kind, 'hand');
    assert.deepStrictEqual(entry.record, act.record);
    // 보관된 기록은 엔진 키로 그대로 검증된다
    const key = store.engineKeys()[0].keys.sig;
    assert.deepStrictEqual(verifyRecord(entry.record, entry.sig, key).errors || [], []);

    const again = new RecordStore(dir);
    assert.strictEqual(again.count, 2);
    assert.strictEqual(again.head, store.head);
    assert.deepStrictEqual(verifyChain(again.range(0, 100), GENESIS, 0), []);
});

test('기록 보관소: 중간 줄을 고치면 다시 열 때 멈추고, 밖에서 받은 줄도 검사에 걸린다', () => {
    const dir = tmpDir();
    const store = new RecordStore(dir);
    const engine = new Engine({ mode: 'dev', allowUnsigned: true, onRecord: (rec, sig) => store.appendHand(rec, sig) });
    store.appendEngineKey(engine.call('info'));
    playFoldHand(engine);
    const entries = store.range(0, 10);
    const forged = JSON.parse(JSON.stringify(entries));
    forged[1].record.result = { tampered: true };
    assert.ok(verifyChain(forged).some((e) => /hash does not match/.test(e)));
    assert.ok(verifyChain([entries[1]]).some((e) => /expected index|prev hash/.test(e)), 'dropping the first line is detected');

    // 프로그램 안에서는 줄을 고칠 수 없다(트리거)
    assert.throws(() => store.db.prepare('UPDATE chain SET line = ? WHERE i = 1').run(JSON.stringify(forged[1])), /append-only/);
    store.close();
    // 트리거를 지우고 DB 를 직접 고쳐도 다시 열 때 사슬 검사에 걸려 뜨지 않는다
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(dir, 'buyin.db'));
    raw.exec('DROP TRIGGER chain_no_update');
    raw.prepare('UPDATE chain SET line = ? WHERE i = 1').run(JSON.stringify(forged[1]));
    raw.close();
    assert.throws(() => new RecordStore(dir), /record chain broken/);
});

test('기록 보관소: 기록을 남기지 못하면 판이 닫히지 않는다', () => {
    const engine = new Engine({ mode: 'dev', allowUnsigned: true, onRecord: () => { throw new Error('disk full'); } });
    const { act } = playFoldHand(engine);
    assert.strictEqual(act.ok, false);
    assert.match(act.error, /disk full/);
});

test('기록 보관소: 엔진 키 줄에 증명서 report_data 가 들어간다', () => {
    const store = new RecordStore(tmpDir());
    const keys = new Engine({ mode: 'dev' }).call('info').keys;
    const e = store.appendEngineKey({ name: 'x', version: '0', mode: 'dstack', keys, attestation: { type: 'dstack-tdx', reportData: 'ab'.repeat(32), quote: 'q', appId: 'app' } });
    assert.strictEqual(e.attestation.reportData, 'ab'.repeat(32));
    assert.strictEqual(e.attestation.quote, undefined, 'quote itself is not stored (it is large and re-fetchable)');
    assert.strictEqual(e.keys.sigFp, C.fingerprint(keys.sig));
});

test('기록 보관소: 공개 영수증은 카드 없이 위치·해시만, 내 판은 내 키 지문으로만 찾는다(다시 열어도)', () => {
    const dir = tmpDir();
    const store = new RecordStore(dir);
    const a = C.publicJwk(C.generateKeyPair().publicKey), b = C.publicJwk(C.generateKeyPair().publicKey);
    const rec = (handId, seats) => ({ v: 1, handId, tableId: 't1', endedAt: 1, engine: { sigFp: 'x' }, deck: ['As'], seats });
    store.appendHand(rec('h1', [{ seat: 0, odcId: 'a', keys: { sig: a } }, { seat: 1, odcId: 'b', keys: { sig: b } }]), 'sig1');
    store.appendHand(rec('h2', [{ seat: 0, odcId: 'a', keys: { sig: a } }, { seat: 1, odcId: 'c', keys: null }]), 'sig2');

    const r = store.receipt('h1');
    assert.strictEqual(r.handId, 'h1');
    assert.strictEqual(r.hash, store.getHand('h1').hash);
    assert.strictEqual(r.recordHash, C.sha256hex(C.stableStringify(store.getHand('h1').record)));
    assert.ok(!JSON.stringify(r).includes('"As"'), 'receipt has no cards');
    assert.strictEqual(store.receipt('nope'), null);

    assert.deepStrictEqual(store.handsOfKey(C.fingerprint(a)), ['h2', 'h1']);
    assert.deepStrictEqual(store.handsOfKey(C.fingerprint(b)), ['h1']);
    assert.deepStrictEqual(store.handsOfKey('someone-else'), []);
    const again = new RecordStore(dir);
    assert.deepStrictEqual(again.handsOfKey(C.fingerprint(a)), ['h2', 'h1']);
});

test('기록 보관소: 테이블 공개 기록은 그 테이블의 끝난 판만, 카드·회원 번호 없이 [TABLE_RECORD_2026_11_10]', () => {
    const store = new RecordStore(tmpDir());
    const rec = (handId, tableId) => ({ v: 1, handId, tableId, endedAt: 1, engine: { sigFp: 'x' }, deck: ['As'], seed: 'secretseed',
        seats: [{ seat: 0, odcId: '501', keys: null }, { seat: 3, odcId: '502', keys: null }],
        stacksStart: { 0: 10, 3: 10 }, stacksEnd: { 0: 9.5, 3: 10.45 }, result: { type: 'showdown', rake: { perSeat: [{ seat: 0, fee: 0.025 }, { seat: 3, fee: 0.025 }] } } });
    store.appendHand(rec('tA.1', 'tA'), 's1');
    store.appendHand(rec('tAB.1', 'tAB'), 's2');
    store.appendHand(rec('tA.2', 'tA'), 's3');
    const t = store.tableResults('tA');
    assert.deepStrictEqual(t.map((h) => h.handId), ['tA.1', 'tA.2']);
    assert.deepStrictEqual(t.map((h) => h.handNo), [1, 2]);
    assert.deepStrictEqual(t[0].seats, [{ seat: 0, start: 10, end: 9.5, rake: 0.025 }, { seat: 3, start: 10, end: 10.45, rake: 0.025 }]);
    const txt = JSON.stringify(t);
    assert.ok(!txt.includes('"As"') && !txt.includes('secretseed') && !txt.includes('501'), 'no cards, seed or member numbers');
    assert.strictEqual(t[0].recordHash, store.receipt('tA.1').recordHash);
    assert.deepStrictEqual(store.tableResults('nope'), []);
});

test('테이블 공개 기록: 금액 단위는 그 테이블 좌석표의 칩 통화(원화 방 KRW) [UNIT_KRW_0_10_27]', () => {
    const { tableReport, tableRecordHtml } = require('../src/tableRecord');
    const store = new RecordStore(tmpDir());
    const rec = (handId, tableId) => ({ v: 1, handId, tableId, endedAt: 1, engine: { sigFp: 'x' }, seats: [{ seat: 0, odcId: '501', keys: null }],
        stacksStart: { 0: 200000 }, stacksEnd: { 0: 203919 }, result: { type: 'showdown', rake: { perSeat: [] } } });
    store.appendEvent('seat-in', { tid: 'a', roomId: 1, tableId: 'tK', sessionId: 's', odcId: '501', buyIn: 200000, currency: 'KRW' });
    store.appendEvent('seat-in', { tid: 'b', roomId: 2, tableId: 'tU', sessionId: 's', odcId: '502', buyIn: 200, currency: 'USDT' });
    store.appendHand(rec('tK.1', 'tK'), 's1');
    store.appendHand(rec('tU.1', 'tU'), 's2');
    store.appendHand(rec('tX.1', 'tX'), 's3');
    assert.deepStrictEqual(store.tableCurrencies('tK'), ['KRW']);
    assert.deepStrictEqual(store.tableCurrencies('tU'), ['USDT']);
    assert.deepStrictEqual(store.tableCurrencies('tX'), []);
    const eng = { name: 'buyin-engine', version: 't', commit: 'c', sigFp: 'x' };
    const k = tableReport(store, 'tK');
    assert.strictEqual(k.currency, 'KRW');
    const html = tableRecordHtml('tK', k, eng, 'https://e');
    assert.ok(html.includes('amounts in <b>KRW</b>') && !html.includes('amounts in USDT'), 'KRW table says KRW');
    assert.ok(tableRecordHtml('tU', tableReport(store, 'tU'), eng, 'https://e').includes('amounts in <b>USDT</b>'));
    const x = tableReport(store, 'tX');
    assert.strictEqual(x.currency, null);
    assert.ok(tableRecordHtml('tX', x, eng, 'https://e').includes("amounts in the table's chip currency"), 'unknown currency is not guessed');
});

test('테이블 공개 기록: 실제 판은 엔진 안 검증(src/verify.js)을 통과하고, 고친 기록은 실패로 나온다 — 카드·씨앗은 안 나간다 [TABLE_RECORD_2026_11_10]', () => {
    const { tableReport, tableRecordHtml } = require('../src/tableRecord');
    const store = new RecordStore(tmpDir());
    const engine = new Engine({ mode: 'dev', allowUnsigned: true, onRecord: (rec, sig) => store.appendHand(rec, sig) });
    store.appendEngineKey(engine.call('info'));
    const { start, act } = playFoldHand(engine);
    assert.ok(act.ok, act.error);
    const tableId = start.handId.split('.')[0];
    const rep = tableReport(store, tableId);
    assert.strictEqual(rep.hands.length, 1);
    assert.ok(rep.hands[0].check.ok, JSON.stringify(rep.hands[0].check.errors));
    assert.ok(rep.allOk);
    const line = store.getHand(start.handId);
    const html = tableRecordHtml(tableId, rep, { name: 'buyin-engine', version: 't', commit: 'c' }, 'https://e');
    assert.ok(html.includes('PASS') && html.includes('all passed: <b>YES</b>'));
    assert.ok(!html.includes(line.record.seed), 'seed not shown');
    assert.ok(!line.record.deck.some((c) => html.includes(`"${c}"`) || html.includes(` ${c} `)), 'deck not shown');
    // 같은 판을 덱만 바꿔 다른 보관소에 넣으면 검증 실패
    const bad = new RecordStore(tmpDir());
    bad.appendEngineKey(engine.call('info'));
    const rec = JSON.parse(JSON.stringify(line.record)); rec.deck = [...rec.deck].reverse();
    bad.appendHand(rec, line.sig);
    const r2 = tableReport(bad, tableId);
    assert.strictEqual(r2.hands[0].check.ok, false);
    assert.ok(r2.hands[0].check.errors.some((e) => /signature|deck/.test(e)));
    assert.strictEqual(r2.allOk, false);
    // 팁 줄 — 그 테이블 것만, 회원 번호 대신 자리 번호
    store.appendEvent('tip', { tableId, fromOdc: 'a', toOdc: 'b', toSeat: 1, n: 1, type: 'flower', amount: 0.2, sig: 'x' });
    store.appendEvent('tip', { tableId: 'other', fromOdc: 'a', toOdc: 'b', toSeat: 1, n: 1, type: 'flower', amount: 0.2, sig: 'x' });
    const r3 = tableReport(store, tableId);
    assert.deepStrictEqual(r3.tips.map((t) => [t.fromSeat, t.toSeat, t.amount, t.signed]), [[0, 1, 0.2, true]]);
    const h3 = tableRecordHtml(tableId, r3, { name: 'e', version: 't', commit: 'c' }, 'https://e');
    assert.ok(h3.includes('seat 0 &rarr; seat 1: 0.200') && h3.includes('Tips: 1'));
    assert.ok(!h3.includes('"a"') && !h3.includes('fromOdc'), 'no member numbers');
    assert.ok(!/"kty"|"d":|privateKey|TOKEN/i.test(JSON.stringify(r3) + h3), 'no keys or tokens');
});

test('열린 테이블은 밖에서 알 수 없다 — isOpen 은 지금 열린 방의 테이블만 [TABLE_RECORD_2026_11_10]', () => {
    const { TableServer } = require('../src/table/TableServer');
    const ts = Object.create(TableServer.prototype);
    ts.rooms = new Map([[7, { tableId: 'tOpen' }]]);
    assert.strictEqual(ts.isOpen('tOpen'), true);
    assert.strictEqual(ts.isOpen('tClosed'), false);
});

test('끝나지 않은 게임은 내 판 검증에서도 기록을 주지 않는다 — 테이블이 닫힌 뒤에만 [MINE_OPEN_0_9_23]', () => {
    const { mineResponse } = require('../src/mine');
    const fake = {
        hands: { 'tA.1': { tableId: 'tA' }, 'tA.2': { tableId: 'tA' }, 'tB.1': { tableId: 'tB' } },
        handsOfKey(fp) { return fp === 'me' ? ['tA.1', 'tA.2', 'tB.1'] : []; },
        receipt(id) { const h = this.hands[id]; return h ? { handId: id, tableId: h.tableId, i: 1, hash: 'h' } : null; },
        getHand(id) { return { handId: id, record: { holes: { 0: ['As', 'Kd'], 1: ['2c', '7h'] } } }; },
        engineKeys() { return []; },
    };
    const isOpen = (tid) => tid === 'tA';
    const [c1, list] = mineResponse(fake, isOpen, 'me');
    assert.strictEqual(c1, 200);
    assert.deepStrictEqual(list.hands.map((h) => [h.handId, !!h.open]), [['tA.1', true], ['tA.2', true], ['tB.1', false]]);
    const [c2, b2] = mineResponse(fake, isOpen, 'me', 'tA.1');
    assert.strictEqual(c2, 409);
    assert.ok(b2.open && !b2.entry && !JSON.stringify(b2).includes('holes'), 'open table: no record, no hole cards');
    // [MINE_CHECK_0_10_26] 열린 테이블의 끝난 판 — 엔진 검증 통과/실패만, 카드 이름은 어디에도 없다
    assert.ok(b2.check && typeof b2.check.ok === 'boolean' && Number.isInteger(b2.check.n));
    for (const c of ['As', 'Kd', '2c', '7h']) assert.ok(!JSON.stringify(b2).includes(c) && !JSON.stringify(list).includes(c), 'no card names: ' + c);
    assert.ok(list.hands[0].check && !list.hands[2].check, 'open-table hands carry the engine check');
    const [c3, b3] = mineResponse(fake, isOpen, 'me', 'tB.1');
    assert.strictEqual(c3, 200);
    assert.ok(b3.entry && b3.entry.record.holes, 'closed table: full record for the player who sat');
    const [c4] = mineResponse(fake, isOpen, 'someone', 'tB.1');
    assert.strictEqual(c4, 404, 'not your hand');
});

test('[EVENT_FIELDS_0_10_95] 판돈 바꾸기 사건이 사슬에 남는다 · 사슬 칸(prev 등)을 덮는 사건은 거절', () => {
    const dir = tmpDir();
    const store = new RecordStore(dir);
    const e = store.appendEvent('stakes', { roomId: 'r1', tableId: 't1', sb: 2, bb: 4, cap: 20, was: { sb: 1, bb: 2, cap: 0 } });
    assert.strictEqual(e.kind, 'stakes');
    assert.deepStrictEqual(e.was, { sb: 1, bb: 2, cap: 0 });
    assert.strictEqual(e.prev, GENESIS, '사슬 prev 그대로');
    assert.throws(() => store.appendEvent('stakes', { roomId: 'r1', prev: { sb: 1, bb: 2 } }), /reserved/);
    assert.throws(() => store.appendEvent('wash', { hash: 'x' }), /reserved/);
    assert.doesNotThrow(() => new RecordStore(dir), '다시 열어도 사슬이 맞다');
});
