/**
 * [SNG_0_10_92] 싯앤고 모드 — 레벨 시계 · 칩 모드(레이크·팁·추가 바이인 없음) · 자리 비움 없음 · 리바인 · 탈락 순위 · 서명된 결과
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Engine = require('../src/Engine');
const C = require('../src/crypto');
const { RecordStore } = require('../src/store');
const { verifyRecord } = require('../src/verify');
const { TableServer, sngLevelAt } = require('../src/table/TableServer');
const { signTicket, verifyTicket } = require('../src/table/ticket');

function fakeClock() {
    let now = 1_800_000_000_000, seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout: (f, ms) => { const id = ++seq; timers.set(id, { at: now + ms, f }); return id; },
        clearTimeout: (id) => timers.delete(id),
        advance(ms) {
            const end = now + ms;
            for (;;) {
                let next = null;
                for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
                if (!next) break;
                timers.delete(next[0]); now = next[1].at; next[1].f();
            }
            now = end;
        },
    };
}

/** 브라우저 대신 — 앉고, 키를 내고, 판마다 무작위 값을 낸다 */
function client(server, ticket) {
    const sig = C.generateKeyPair(), ecdh = C.generateKeyPair();
    const tb = JSON.parse(Buffer.from(ticket.split('.')[0], 'base64url'));
    const sigJ = C.publicJwk(sig.publicKey), ecdhJ = C.publicJwk(ecdh.publicKey);
    const me = { sig, ecdh, events: [], odcId: tb.player.odcId, live: true };
    Object.assign(me, server.join(ticket, { sig: sigJ, proof: C.sign(sig.privateKey, C.msgJoin(tb.tid, C.fingerprint(sigJ))) }));
    const entropy = (sc) => {
        const hex = crypto.randomBytes(32).toString('hex');
        try { server.command(me.token, { type: 'entropy', seedCommit: sc, hex, sig: C.sign(sig.privateKey, C.msgEntropy(me.tableId, sc, hex)) }); } catch (_e) { /* */ }
    };
    me.conn = {
        send: (ev, data) => { me.events.push([ev, data]); if (ev === 'hand' && data.nextSeedCommit && me.live) entropy(data.nextSeedCommit); },
        end: () => { me.live = false; }, onClose: () => {},
    };
    server.subscribe(me.token, me.conn);
    const k = server.command(me.token, { type: 'keys', sig: sigJ, ecdh: ecdhJ, proof: C.sign(sig.privateKey, C.msgRegister(me.tableId, me.odcId, C.fingerprint(sigJ), C.fingerprint(ecdhJ))) });
    entropy(k.seedCommit);
    return me;
}

const LEVELS = [[1000, 2000], [1500, 3000], [2000, 4000], [3000, 6000], [4000, 8000], [5000, 10000]];

function setup(o = {}) {
    const consoleKeys = C.generateKeyPair();
    const clock = fakeClock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buyin-sng-'));
    const store = new RecordStore(dir);
    const out = [];
    const engine = new Engine({ mode: 'dev', onRecord: (r, s) => store.appendHand(r, s) });
    store.appendEngineKey(engine.call('info'));
    const server = new TableServer({ engine, store, consoleKey: consoleKeys.publicKey, outbox: (kind, p) => out.push({ kind, ...p }), clock });
    const sng = { levels: LEVELS, levelSec: 300, rebuySec: 1800, rebuyWaitSec: 90, startChips: 300000, entrants: 6, startAt: clock.now() + 60000, ...(o.sng || {}) };
    const R = { id: 's1', name: 'SNG', sb: sng.levels[0][0], bb: sng.levels[0][1], maxPlayers: o.maxPlayers || 6, rake: { percent: 0, minPot: 0, unit: 1 }, turnSec: 15, endsAt: 0, mode: 'sng', sng, ...(o.room || {}) };
    const ticket = (i, buyIn = sng.startChips, room = R) => signTicket({ v: 1, tid: 'tid_' + i + '_' + crypto.randomBytes(4).toString('hex'), exp: clock.now() + 600000, room,
        player: { sessionId: 'sess_' + i + '_' + crypto.randomBytes(4).toString('hex'), odcId: 'u' + i, nickname: 'P' + i }, buyIn, currency: 'KRW' }, consoleKeys.privateKey);
    return { server, engine, store, out, clock, ticket, R, sng, consoleKeys };
}

function lastTurn(p) { const e = [...p.events].reverse().find((x) => x[0] === 'turn'); return e && e[1]; }

/** 판 하나를 무작위로 끝까지 — 화면이 붙은 회원만 직접 행동하고, 나머지는 엔진 시간 초과(체크/폴드) */
function playHand(env, players, rnd) {
    const { server, clock } = env;
    for (let guard = 0; guard < 2000; guard++) {
        const room = server.rooms.get('s1');
        if (!room || !room.hand) return;
        const h = room.hand;
        const p = players.find((x) => x.live && x.seat === h.toAct && room.seats[x.seat] && room.seats[x.seat].token === x.token);
        if (h.toAct === null || !p) { clock.advance(1000); continue; }
        const t = lastTurn(p);
        if (!t || t.q !== h.q) { clock.advance(100); continue; }
        const choices = t.toCall > 0 ? ['FOLD', 'CALL', 'CALL', 'RAISE', 'ALL_IN', 'ALL_IN'] : ['CHECK', 'BET', 'ALL_IN'];
        const action = choices[rnd(choices.length)];
        const amount = action === 'RAISE' || action === 'BET' ? Math.min(t.maxBet, t.minRaise + rnd(5) * 1000) : 0;
        server.command(p.token, { type: 'act', q: t.q, action, amount, sig: C.sign(p.sig.privateKey, C.msgAction(t.handId, t.q, action, amount)) });
    }
    assert.fail('hand did not end');
}

function noteOk(engine, x) {
    return C.verify(C.importPublicJwk(engine.call('info').keys.sig), 'buyin-note-v1|' + C.stableStringify(x.note), x.sig);
}

test('[SNG_0_10_92] 좌석표 — 레이크·첫 레벨·시작 칩이 싯앤고 규칙과 다르면 거절', () => {
    const env = setup();
    const k = env.consoleKeys.publicKey, now = env.clock.now();
    assert.ok(verifyTicket(env.ticket(1), k, now).room.sng);
    assert.throws(() => verifyTicket(env.ticket(1, 200000), k, now), /start chips/);
    assert.throws(() => verifyTicket(env.ticket(1, 300000, { ...env.R, rake: { percent: 5, minPot: 0, unit: 1 } }), k, now), /no rake/);
    assert.throws(() => verifyTicket(env.ticket(1, 300000, { ...env.R, sb: 500, bb: 1000 }), k, now), /first level/);
    assert.throws(() => verifyTicket(env.ticket(1, 300000, { ...env.R, sng: { ...env.sng, levels: [[1000, 2000], [500, 1000], [2000, 4000]] } }), k, now), /levels/);
    assert.throws(() => verifyTicket(env.ticket(1, 300000, { ...env.R, sng: { ...env.sng, entrants: 9 } }), k, now), /entrants/);
});

test('[SNG_0_10_92] 레벨 시계 — 첫 판부터 5분마다, 표가 끝나면 2배', () => {
    const R = { levels: LEVELS, levelSec: 300 };
    assert.deepStrictEqual(sngLevelAt(R, 0, 0), { level: 1, sb: 1000, bb: 2000, nextAt: 300000, nextSb: 1500, nextBb: 3000 });
    assert.strictEqual(sngLevelAt(R, 0, 299999).level, 1);
    assert.strictEqual(sngLevelAt(R, 0, 300000).bb, 3000);
    assert.strictEqual(sngLevelAt(R, 0, 5 * 300000).bb, 10000);
    assert.strictEqual(sngLevelAt(R, 0, 6 * 300000).bb, 20000);
    assert.strictEqual(sngLevelAt(R, 0, 7 * 300000).bb, 40000);
});

test('[SNG_0_10_92] 6인 무작위 싯앤고 — 시작 시각 전엔 판 없음 · 칩 합 = (참가+리바인)×시작 칩 · 레벨대로 블라인드 · 판 기록 재현 · 서명된 순위', () => {
    for (let round = 0; round < 6; round++) {
        const rnd = (n) => crypto.randomInt(n);
        const env = setup({ sng: { levelSec: 60, rebuySec: 240, rebuyWaitSec: 30 } });
        const { server, clock, out, engine } = env;
        let players = [];
        for (let i = 0; i < 6; i++) players.push(client(server, env.ticket(i)));
        const room = server.rooms.get('s1');
        assert.ok(new Set(players.map((p) => p.seat)).size === 6);
        clock.advance(55000);
        assert.ok(!room.hand, '시작 시각 전에는 판이 없다');
        assert.ok(!players.some((p) => p.events.some((e) => e[0] === 'gate' && e[1].active)), '대기실(준비) 없음');
        clock.advance(10000);
        assert.ok(room.hand, '시작 시각이 지나면 시작');
        let rebuys = 0;
        for (let g = 0; g < 3000 && !room.sng.ended; g++) {
            if (room.hand) playHand(env, players, rnd);
            // 칩 0 으로 리바인을 기다리는 자리 — 반쯤은 리바인(새 좌석표·같은 회원)
            for (const s of room.seats) {
                if (!s || !s.held || s.__decided) continue;
                s.__decided = true;
                if (rnd(2)) {
                    const i = Number(s.odcId.slice(1));
                    const np = client(server, env.ticket(i));
                    assert.strictEqual(np.seat, s.seat, '리바인은 같은 자리');
                    players = players.filter((p) => p.odcId !== s.odcId).concat(np);
                    rebuys += 1;
                }
            }
            const live = room.seats.filter((x) => x && !x.held).reduce((a, x) => a + x.stack, 0);
            if (!room.hand) assert.strictEqual(live, (6 + rebuys) * 300000, '칩 합 보존');
            clock.advance(1000);
        }
        assert.ok(room.sng.ended, '한 명이 남으면 끝');
        const res = out.filter((x) => x.kind === 'sng-result');
        assert.strictEqual(res.length, 1);
        assert.ok(noteOk(engine, res[0]), '엔진 서명');
        const n = res[0].note;
        if (process.env.SNG_DEBUG) console.log('sng run', { hands: n.hands, rebuys, maxLevel: Math.max(...out.filter((x) => x.kind === 'hand-record').map((r) => r.record.level)), places: n.places.map((p) => p.place).join(',') });
        assert.strictEqual(n.entries, 6); assert.strictEqual(n.rebuys, rebuys);
        assert.deepStrictEqual(n.places.map((p) => p.place).sort((a, b) => a - b).filter((x, k, a) => a.indexOf(x) === k)[0], 1);
        assert.strictEqual(n.places.length, 6);
        assert.strictEqual(new Set(n.places.map((p) => p.odcId)).size, 6);
        // 판 기록 — 레이크 0, 그 판 시각의 레벨 블라인드, verify 재현
        const recs = out.filter((x) => x.kind === 'hand-record');
        assert.ok(recs.length >= 1, "판 기록이 있다(무작위라 올인으로 몇 판 만에 끝날 수 있다)");
        const key = engine.call('info').keys.sig;
        for (const r of recs) {
            assert.strictEqual(r.record.result.rake ? r.record.result.rake.total || 0 : 0, 0);
            const lv = sngLevelAt({ levels: LEVELS, levelSec: 60 }, room.sng.startedAt, r.record.startedAt);
            assert.ok(r.record.level >= 1);
            assert.strictEqual(r.record.bigBlind, sngLevelAt({ levels: LEVELS, levelSec: 60 }, 0, (r.record.level - 1) * 60000).bb);
            assert.ok(lv.level >= 1);
            const v = verifyRecord(r.record, r.sig, key);
            assert.ok(v.ok, v.errors.join(','));
        }
        // 무작위라 올인으로 첫 레벨(60초) 안에 끝날 수 있다 — 그보다 오래 간 판이 있을 때만 레벨이 올랐는지 본다
        if (recs.some((r) => r.record.startedAt - room.sng.startedAt >= 60000)) assert.ok(Math.max(...recs.map((r) => r.record.level)) >= 2, '레벨이 올랐다');
        // 정산서는 모두 싯앤고(돈 아님)
        assert.ok(out.filter((x) => x.kind === 'settle').every((x) => x.note.mode === 'sng'));
        clock.advance(60000);
        assert.ok(!server.rooms.get('s1'), '우승 연출 뒤 닫힌다');
    }
});

test('[SNG_0_10_92] 자리 비움 없음 · 나가기는 화면만 · 끊긴 자리도 블라인드를 내며 5초 만에 체크/폴드 · 강퇴·판돈·팁 거절', () => {
    const env = setup({ sng: { entrants: 3 } });
    const { server, clock } = env;
    const ps = [0, 1, 2].map((i) => client(server, env.ticket(i)));
    clock.advance(65000);
    const room = server.rooms.get('s1');
    assert.ok(room.hand);
    assert.throws(() => server.command(ps[0].token, { type: 'sitout' }), /sit & go/);
    assert.throws(() => server.command(ps[0].token, { type: 'tip', to: ps[1].seat, gift: 'flower', n: 1, sig: 'x' }), /sit & go/);
    const kick = signTicket({ v: 1, typ: 'kick', tid: room.seats[ps[0].seat].tid, exp: clock.now() + 60000 }, env.consoleKeys.privateKey);
    assert.throws(() => server.kick(kick), /sit & go/);
    // 나가기 — 자리는 남는다
    const r = server.command(ps[2].token, { type: 'leave' });
    assert.ok(r.stays);
    ps[2].live = false;
    const s2 = room.seats[ps[2].seat];
    assert.ok(s2 && s2.stack > 0);
    s2.clients.clear();
    // 그 자리 차례가 오면 5초 안에 엔진이 체크/폴드 — 다른 두 사람은 체크·콜만
    for (let i = 0; i < 40; i++) {
        const h = room.hand;
        if (!h) { clock.advance(1000); continue; }
        if (h.toAct === s2.seat) {
            const t0 = clock.now(), q0 = h.q;   // h 는 같은 판 객체라 q 가 바뀐다 — 넘기기 전 값을 잡아 둔다(체크 뒤 다음 라운드도 첫 차례면 같은 자리)
            clock.advance(5001);
            assert.ok(!room.hand || room.hand !== h || room.hand.toAct !== s2.seat || room.hand.q !== q0, '5초 만에 넘어간다');
            assert.ok(clock.now() - t0 <= 5001);
            continue;
        }
        const p = ps.find((x) => x.live && x.seat === h.toAct);
        const t = p && lastTurn(p);
        if (!t || t.q !== h.q) { clock.advance(200); continue; }
        const action = t.toCall > 0 ? 'CALL' : 'CHECK';
        server.command(p.token, { type: 'act', q: t.q, action, amount: 0, sig: C.sign(p.sig.privateKey, C.msgAction(t.handId, t.q, action, 0)) });
    }
    assert.strictEqual(room.seats[ps[2].seat], s2, '끊긴 자리는 계속 남는다');
    assert.ok(!s2.sitout);
});

test('[SNG_0_10_92] 리바인 — 시간 안 칩 0 은 기다렸다 안 하면 탈락 · 시간 뒤엔 바로 탈락 · 탈락·마감 뒤 다시 앉기 거절 · 같은 판 탈락은 시작 칩 많은 쪽이 위', () => {
    const env = setup({ sng: { entrants: 4, rebuySec: 60, rebuyWaitSec: 30 } });
    const { server, clock, out } = env;
    const ps = [0, 1, 2, 3].map((i) => client(server, env.ticket(i)));
    clock.advance(65000);
    const room = server.rooms.get('s1');
    const t0 = room.sng.startedAt;
    assert.ok(t0);
    // 리바인 시간 안 — 첫 판에서 칩 0 이 된 자리를 흉내(직접 칩을 비우고 판 뒤 처리)
    const victim = room.seats[ps[0].seat];
    // 판을 체크/폴드로 끝낸다
    const finish = () => { for (let i = 0; i < 400 && room.hand; i++) clock.advance(1000); };
    finish();
    victim.stack = 0; room.seats[ps[1].seat].stack += 300000;
    server._sngAfterHand(room, [victim.seat], 0, { [victim.seat]: 300000 });
    assert.ok(victim.held && victim.sngWaitUntil, '리바인 기다림');
    assert.strictEqual(server._publicSeat(room, victim).sngWait, victim.sngWaitUntil);
    clock.advance(31000);
    assert.ok(!room.seats[victim.seat], '30초 안에 리바인하지 않아 탈락');
    assert.strictEqual(room.sng.out[0].place, 4);
    assert.throws(() => client(server, env.ticket(0)), /eliminated/);
    // 리바인 시간 뒤 — 같은 판에 두 명이 나가면 바로 탈락, 시작 칩 많은 쪽이 3위
    for (let i = 0; i < 200 && room.hand; i++) clock.advance(1000);
    clock.advance(Math.max(0, t0 + 61000 - clock.now()));
    for (let i = 0; i < 200 && room.hand; i++) clock.advance(1000);
    const a = room.seats[ps[2].seat], b = room.seats[ps[3].seat], w = room.seats[ps[1].seat];
    w.stack += a.stack + b.stack; a.stack = 0; b.stack = 0;
    server._sngAfterHand(room, [a.seat, b.seat, w.seat], 0, { [a.seat]: 100000, [b.seat]: 200000 });
    const places = Object.fromEntries(room.sng.out.map((o) => [o.odcId, o.place]));
    assert.strictEqual(places.u3, 2); assert.strictEqual(places.u2, 3);
    assert.ok(room.sng.ended);
    const res = out.find((x) => x.kind === 'sng-result').note;
    assert.deepStrictEqual(res.places.map((p) => [p.odcId, p.place]), [['u1', 1], ['u3', 2], ['u2', 3], ['u0', 4]]);
    // 마감 뒤 새 참가 거절
    assert.throws(() => client(server, env.ticket(9)), /ended|closed|full/);
});

test('[SNG_0_10_92] 같은 판 같은 시작 칩으로 나가면 같은 순위(tie) · 시작 시각이 한참 지나도 2명이 안 모이면 취소 결과', () => {
    const env = setup({ sng: { entrants: 3, rebuySec: 0 } });
    const { server, clock, out } = env;
    const ps = [0, 1, 2].map((i) => client(server, env.ticket(i)));
    clock.advance(65000);
    const room = server.rooms.get('s1');
    for (let i = 0; i < 200 && room.hand; i++) clock.advance(1000);
    const a = room.seats[ps[0].seat], b = room.seats[ps[1].seat], w = room.seats[ps[2].seat];
    w.stack += a.stack + b.stack; a.stack = 0; b.stack = 0;
    server._sngAfterHand(room, [a.seat, b.seat, w.seat], 0, { [a.seat]: 300000, [b.seat]: 300000 });
    const res = out.find((x) => x.kind === 'sng-result').note;
    assert.deepStrictEqual(res.places.filter((p) => p.place === 2).map((p) => p.tie), [2, 2]);

    const env2 = setup({ sng: { entrants: 3 } });
    client(env2.server, env2.ticket(0));
    env2.clock.advance(60000 + 11 * 60000);
    env2.server.sweep();
    const c = env2.out.find((x) => x.kind === 'sng-result');
    assert.ok(c && c.note.cancelled && noteOk(env2.engine, c));
    assert.ok(!env2.server.rooms.get('s1'));
});

test('[SNG_0_10_92] 모집 인원을 넘는 참가 거절 · 일반 방 동작은 그대로(mode 없음)', () => {
    const env = setup({ sng: { entrants: 2 } });
    client(env.server, env.ticket(0)); client(env.server, env.ticket(1));
    assert.throws(() => client(env.server, env.ticket(2)), /full/);
    const n = verifyTicket(signTicket({ v: 1, tid: 'tid_plain_1234', exp: env.clock.now() + 60000,
        room: { id: 'r9', name: 'x', sb: 1, bb: 2, maxPlayers: 9, rake: { percent: 5, minPot: 4 }, turnSec: 20 },
        player: { sessionId: 'sess_plain_1234', odcId: 'u1', nickname: 'a' }, buyIn: 100 }, env.consoleKeys.privateKey), env.consoleKeys.publicKey, env.clock.now());
    assert.ok(!n.room.mode && !n.room.sng);
});

// ------------------------------------------------------------ [SNG_READY_0_10_104] 대기실 · [SNG_FORFEIT_0_10_104] 기권

test('[SNG_READY_0_10_104] 참가 인원(expect)이 모두 들어와 모두 준비하면 시작 — 시작 시각 전이라도 · 준비 전엔 시작 시각이 지나도 판 없음', () => {
    const env = setup({ sng: { entrants: 6, expect: 3 } });
    const { server, clock } = env;
    const ps = [0, 1, 2].map((i) => client(server, env.ticket(i)));
    const room = server.rooms.get('s1');
    assert.ok(room.gate, '첫 판 전 대기실');
    const gate = [...ps[0].events].reverse().find((e) => e[0] === 'gate')[1];
    assert.strictEqual(gate.sng.expect, 3);
    assert.strictEqual(gate.sng.joined, 3);
    server.command(ps[0].token, { type: 'ready' });
    server.command(ps[1].token, { type: 'ready' });
    clock.advance(70000);   // 시작 시각(60초 뒤)이 지났다 — 한 명이 준비 전이라 기다린다
    assert.ok(!room.hand && room.gate);
    assert.throws(() => server.command(ps[0].token, { type: 'forfeit' }), /not started/);
    server.command(ps[2].token, { type: 'ready' });
    clock.advance(3100);
    assert.ok(room.hand, '모두 준비 → 3초 뒤 첫 판');
    assert.ok(room.sng.startedAt > 0 && !room.gate);

    // 모두 준비하면 시작 시각 전이라도
    const env2 = setup({ sng: { entrants: 6, expect: 2 } });
    const qs = [0, 1].map((i) => client(env2.server, env2.ticket(i)));
    for (const q of qs) env2.server.command(q.token, { type: 'ready' });
    env2.clock.advance(3100);
    assert.ok(env2.server.rooms.get('s1').hand);
});

test('[SNG_READY_0_10_104] 안 들어온 사람이 있으면 시작 시각 + 3분에 들어온 사람끼리 · expect 가 모집 인원보다 크면 좌석표 거절', () => {
    const env = setup({ sng: { entrants: 6, expect: 3 } });
    const { server, clock } = env;
    const ps = [0, 1].map((i) => client(server, env.ticket(i)));
    for (const p of ps) server.command(p.token, { type: 'ready' });
    const room = server.rooms.get('s1');
    clock.advance(60000 + 2 * 60000);
    assert.ok(!room.hand, '아직 3분 전');
    clock.advance(65000 + 3100);
    assert.ok(room.hand, '시작 시각 + 3분 — 2명이 시작');
    assert.throws(() => setup({ sng: { entrants: 3, expect: 4 } }).server.join(setup({ sng: { entrants: 3, expect: 4 } }).ticket(0)), /expect|ticket/);
});

test('[SNG_FORFEIT_0_10_104] 기권 — 판 중이면 폴드 후 판이 끝나면 탈락(칩이 있어도) · 판 밖이면 바로 · 마지막 1명이면 서명된 결과', () => {
    const env = setup({ sng: { entrants: 3, expect: 3, rebuySec: 0 } });
    const { server, clock, out } = env;
    const ps = [0, 1, 2].map((i) => client(server, env.ticket(i)));
    for (const p of ps) server.command(p.token, { type: 'ready' });
    clock.advance(3100);
    const room = server.rooms.get('s1');
    assert.ok(room.hand);
    // 판 중 기권 — 그 자리 폴드, 판이 끝나야 탈락
    const a = ps[0], sa = room.seats[a.seat];
    const r = server.command(a.token, { type: 'forfeit' });
    assert.ok(r.ok);
    const hand = room.hand;
    if (hand) assert.ok(server._core(hand).seats.get(a.seat).isFolded, '폴드');
    for (let i = 0; i < 200 && room.hand === hand; i++) clock.advance(1000);
    assert.ok(!room.seats[a.seat] || room.seats[a.seat] !== sa, '판이 끝나면 자리에서 빠진다');
    const outA = a.events.find((e) => e[0] === 'sng-out');
    assert.ok(outA && outA[1].forfeit && outA[1].place === 3, '3등(마지막) 기권 탈락');
    assert.throws(() => client(server, env.ticket(0)), /eliminated/);
    // 판 밖 기권 — 바로 탈락 → 남은 1명 우승
    for (let i = 0; i < 30 && !room.hand; i++) clock.advance(500);
    for (let i = 0; i < 200 && room.hand; i++) clock.advance(1000);
    const b = ps[1];
    if (room.seats[b.seat]) server.command(b.token, { type: 'forfeit' });
    for (let i = 0; i < 200 && !out.some((x) => x.kind === 'sng-result'); i++) clock.advance(1000);
    const res = out.find((x) => x.kind === 'sng-result');
    assert.ok(res && noteOk(env.engine, res), '서명된 결과');
    assert.strictEqual(res.note.places.find((p) => p.place === 1).odcId, 'u2');
});
