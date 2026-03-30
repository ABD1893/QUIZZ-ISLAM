const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const path = require("path");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, "public")));

// ═══════════════════════════════════════════
// GAME STATE
// ═══════════════════════════════════════════
const HOST_PIN = "2293";
const PTS = { cash: 5, square: 3, duo: 1 };
const FIXED_ORDER = [34,7,42,19,50,11,28,3,45,16,22,38,1,49,9,31,44,14,6,47,23,36,13,40,17,5,32,20,43,10,27,48,2,37,15,41,25,8,46,12,33,21,35,4,29,18,39,24,30,26];

let game = createFreshGame();

function createFreshGame() {
  return {
    phase: "waiting",      // waiting | game | end
    numTeams: 3,
    teams: [],             // [{name, color, code, score}]
    teamCodes: {},         // code -> teamIdx
    current: 0,
    questionState: [],     // per team: {mode, pending, answer, cashText, validated, duoOpts}
    revealed: false,
    timerVal: 45,
    timerActive: false,
    timerDone: false,
  };
}

const COLORS = ["#4f8ef7","#22b87a","#f7934f","#9b59b6","#e74c3c","#1abc9c"];

function genCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function setupTeams(n) {
  game.teams = [];
  game.teamCodes = {};
  for (let i = 0; i < n; i++) {
    let code;
    do { code = genCode(); } while (game.teamCodes[code] !== undefined);
    game.teamCodes[code] = i;
    game.teams.push({ name: `Équipe ${i+1}`, color: COLORS[i % COLORS.length], code, score: 0, ready: false });
  }
}

function startQuestion() {
  game.questionState = game.teams.map((t, ti) => {
    const q = FIXED_ORDER[game.current];
    const wrongOpts = QUESTIONS[q].opts.filter((_,i) => i !== QUESTIONS[q].ans);
    const pick = wrongOpts[Math.floor(Math.random() * wrongOpts.length)];
    const duo = Math.random() > 0.5
      ? [QUESTIONS[q].opts[QUESTIONS[q].ans], pick]
      : [pick, QUESTIONS[q].opts[QUESTIONS[q].ans]];
    return { mode: null, pending: null, answer: null, cashText: "", validated: null, duoOpts: duo };
  });
  game.revealed = false;
  game.timerVal = 45;
  game.timerDone = false;
  startTimer();
}

// ─── TIMER ───
let timerInterval = null;

function startTimer() {
  stopTimer();
  game.timerActive = true;
  timerInterval = setInterval(() => {
    game.timerVal--;
    if (game.timerVal <= 0) {
      game.timerVal = 0;
      game.timerDone = true;
      game.timerActive = false;
      stopTimer();
    }
    broadcast({ type: "timer", val: game.timerVal, done: game.timerDone });
    // auto-stop if all answered
    const all = game.questionState.every(s => s.mode && s.answer !== null);
    if (all) { stopTimer(); game.timerActive = false; broadcast({ type: "timer", val: game.timerVal, done: false }); }
  }, 1000);
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  game.timerActive = false;
}

function addTime(secs) {
  game.timerVal += secs;
  game.timerDone = false;
  if (!timerInterval) startTimer();
  broadcast({ type: "timer", val: game.timerVal, done: false });
}

// ─── REVEAL ───
function doReveal() {
  stopTimer();
  game.revealed = true;
  const qid = FIXED_ORDER[game.current];
  const q = QUESTIONS[qid];
  game.questionState.forEach((s, ti) => {
    if (!s.mode || s.answer === null) return;
    if (s.mode === "cash") { if (s.validated === true) game.teams[ti].score += PTS.cash; }
    else if (s.mode === "square") { if (s.answer === q.ans) game.teams[ti].score += PTS.square; }
    else if (s.mode === "duo") {
      const chosen = typeof s.answer === "number" ? s.duoOpts[s.answer] : s.answer;
      if (chosen === q.opts[q.ans]) game.teams[ti].score += PTS.duo;
    }
  });
  broadcastState();
}

// ─── BROADCAST ───
const clients = new Map(); // ws -> { role: "host"|"team", teamIdx: number|null }

function broadcast(msg) {
  const data = JSON.stringify(msg);
  wss.clients.forEach(ws => { if (ws.readyState === WebSocket.OPEN) ws.send(data); });
}

function broadcastState() {
  const qid = FIXED_ORDER[game.current];
  const q = QUESTIONS[qid];

  // Build per-team public view (hide answers until revealed)
  const teamsPublic = game.teams.map((t, ti) => {
    const s = game.questionState[ti] || {};
    return {
      name: t.name,
      color: t.color,
      score: t.score,
      mode: s.mode,
      pending: s.pending,
      hasAnswer: s.answer !== null,
      answer: game.revealed ? s.answer : null,
      validated: game.revealed ? s.validated : null,
      duoOpts: s.duoOpts,
    };
  });

  // Host gets full data
  const hostMsg = JSON.stringify({
    type: "state",
    role: "host",
    phase: game.phase,
    teams: game.teams.map((t,ti) => {
      const s = game.questionState[ti] || {};
      return { ...t, mode: s.mode, answer: s.answer, validated: s.validated, duoOpts: s.duoOpts };
    }),
    current: game.current,
    total: FIXED_ORDER.length,
    qid,
    question: q,
    revealed: game.revealed,
    timerVal: game.timerVal,
    timerDone: game.timerDone,
  });

  // Participants get limited data
  const pubMsg = JSON.stringify({
    type: "state",
    role: "participant",
    phase: game.phase,
    teams: teamsPublic,
    current: game.current,
    total: FIXED_ORDER.length,
    qid,
    question: { q: q.q, opts: q.opts, ans: game.revealed ? q.ans : -1, proof: game.revealed ? q.proof : "" },
    revealed: game.revealed,
    timerVal: game.timerVal,
    timerDone: game.timerDone,
  });

  wss.clients.forEach(ws => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const info = clients.get(ws);
    if (info && info.role === "host") ws.send(hostMsg);
    else ws.send(pubMsg);
  });
}

// ═══════════════════════════════════════════
// WEBSOCKET MESSAGES
// ═══════════════════════════════════════════
wss.on("connection", ws => {
  clients.set(ws, { role: null, teamIdx: null });

  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const info = clients.get(ws);

    switch (msg.type) {

      // ── AUTH ──
      case "host-auth":
        if (msg.pin === HOST_PIN) {
          clients.set(ws, { role: "host", teamIdx: null });
          ws.send(JSON.stringify({ type: "host-auth-ok" }));
          broadcastState();
        } else {
          ws.send(JSON.stringify({ type: "host-auth-fail" }));
        }
        break;

      case "team-auth":
        const idx = game.teamCodes[msg.code];
        if (idx !== undefined && !game.teams[idx].ready) {
          game.teams[idx].ready = true;
          clients.set(ws, { role: "team", teamIdx: idx });
          ws.send(JSON.stringify({ type: "team-auth-ok", teamIdx: idx, team: game.teams[idx] }));
          broadcastState();
        } else if (idx !== undefined && game.teams[idx].ready) {
          ws.send(JSON.stringify({ type: "team-auth-fail", reason: "already-used" }));
        } else {
          ws.send(JSON.stringify({ type: "team-auth-fail", reason: "invalid" }));
        }
        break;

      // ── HOST ACTIONS ──
      case "host-setup":
        if (info.role !== "host") break;
        setupTeams(msg.numTeams);
        game.phase = "waiting";
        broadcastState();
        break;

      case "host-start":
        if (info.role !== "host") break;
        game.phase = "game";
        game.current = 0;
        startQuestion();
        broadcastState();
        break;

      case "host-reveal":
        if (info.role !== "host") break;
        doReveal();
        break;

      case "host-next":
        if (info.role !== "host") break;
        game.current++;
        if (game.current >= FIXED_ORDER.length) { game.phase = "end"; stopTimer(); broadcastState(); }
        else { startQuestion(); broadcastState(); }
        break;

      case "host-add-time":
        if (info.role !== "host") break;
        addTime(15);
        break;

      case "host-validate-cash":
        if (info.role !== "host") break;
        if (game.questionState[msg.teamIdx]) {
          game.questionState[msg.teamIdx].validated = msg.ok;
          if (msg.editedAnswer) game.questionState[msg.teamIdx].answer = msg.editedAnswer;
          broadcastState();
        }
        break;

      case "host-recheck":
        if (info.role !== "host") break;
        if (game.questionState[msg.teamIdx]) { game.questionState[msg.teamIdx].validated = null; broadcastState(); }
        break;

      case "host-reset":
        if (info.role !== "host") break;
        stopTimer();
        game = createFreshGame();
        broadcast({ type: "reset" });
        break;

      // ── TEAM ACTIONS ──
      case "team-set-name":
        if (info.role !== "team") break;
        game.teams[info.teamIdx].name = msg.name.slice(0,20);
        broadcastState();
        break;

      case "team-select-mode":
        if (info.role !== "team") break;
        if (!game.questionState[info.teamIdx]) break;
        if (game.questionState[info.teamIdx].mode) break;
        game.questionState[info.teamIdx].pending = msg.mode;
        broadcastState();
        break;

      case "team-confirm-mode":
        if (info.role !== "team") break;
        if (!game.questionState[info.teamIdx]) break;
        const qs = game.questionState[info.teamIdx];
        if (qs.pending && !qs.mode) { qs.mode = qs.pending; qs.pending = null; broadcastState(); }
        break;

      case "team-cancel-mode":
        if (info.role !== "team") break;
        if (game.questionState[info.teamIdx]) { game.questionState[info.teamIdx].pending = null; broadcastState(); }
        break;

      case "team-answer":
        if (info.role !== "team") break;
        if (!game.questionState[info.teamIdx]) break;
        if (game.questionState[info.teamIdx].answer !== null) break;
        game.questionState[info.teamIdx].answer = msg.answer;
        if (msg.cashText) game.questionState[info.teamIdx].cashText = msg.cashText;
        const allDone = game.questionState.every(s => s.mode && s.answer !== null);
        if (allDone) { stopTimer(); }
        broadcastState();
        break;
    }
  });

  ws.on("close", () => { clients.delete(ws); });
});

// ═══════════════════════════════════════════
// QUESTIONS DATA
// ═══════════════════════════════════════════
const QUESTIONS = {
1:{q:"Dans quelle sourate trouve-t-on le mot « wal yatalattaf » correspondant à la moitié du Coran et signifiant équilibre ?",opts:["Maryam (19)","Al-Isra (17)","Al-Kahf (18)","Taha (20)"],ans:2,proof:"Sourate Al-Kahf (18), verset 19. Le mot « wal yatalattaf » est considéré par certains savants comme le milieu exact du Coran."},
2:{q:"Dans quelle sourate Ibrahim est-il appelé « Khalil Allah » (l'ami d'Allah) ?",opts:["Al-Baqara (2)","An-Nisa (4)","Ibrahim (14)","Al-Anbiya (21)"],ans:1,proof:"Sourate An-Nisa (4:125) : « Et Allah a pris Ibrahim pour ami intime (khalil). »"},
3:{q:"Quelle sourate contient le nom d'Allah dans chacun de ses versets ?",opts:["Al-Mujadila (58)","Al-Ikhlas (112)","Al-Haqqah (69)","Al-Qalam (68)"],ans:0,proof:"Al-Mujadila (58) est la seule sourate du Coran où le nom « Allah » apparaît dans chacun de ses 22 versets, sans exception."},
4:{q:"Dans quelle sourate Allah interdit clairement la moquerie, les mauvaises suppositions et la médisance — avec notamment la parole « l'un de vous mangerait-il la chair de son frère mort ? »",opts:["An-Nur (24)","Al-Hujurat (49)","Al-Isra (17)","Al-Ma'idah (5)"],ans:1,proof:"Sourate Al-Hujurat (49:11-12) : interdiction de la moquerie (v.11), interdiction de la suspicion et de la médisance avec la métaphore de manger la chair de son frère mort (v.12)."},
5:{q:"Combien de sourates sont mecquoises selon la majorité des savants ?",opts:["82","84","86","90"],ans:2,proof:"Selon l'avis majoritaire des ulémas, 86 sourates sont mecquoises et 28 sont médinoises. (Al-Itqan, As-Suyuti)"},
6:{q:"Quelles sourates commencent par les lettres mystérieuses « Ta-Sin-Mim » (طسم) ?",opts:["Al-Qasas (28) & As-Saffat (37)","Al-Qasas (28) & Ash-Shu'ara (26)","Al-Qasas (28) & Ad-Dukhan (44)","Al-Qasas (28) & Hud (11)"],ans:1,proof:"Seules Ash-Shu'ara (26) et Al-Qasas (28) commencent par « Ta-Sin-Mim » parmi les Huruf Muqatta'at."},
7:{q:"Combien de sourates commencent par des lettres mystérieuses (Huruf Muqatta'at) ?",opts:["25","29","33","37"],ans:1,proof:"29 sourates du Coran commencent par des lettres isolées mystérieuses (Huruf Muqatta'at), dont Alif-Lam-Mim, Ya-Sin, etc."},
8:{q:"Quel prophète a failli porter un jugement injuste dans la sourate 38 (Sad) ?",opts:["Sulayman","Musa","Dawud","Ibrahim"],ans:2,proof:"Sourate Sad (38:21-25) : Dawud fut mis à l'épreuve par deux hommes venus soumettre un différend. Il se hâta de juger, puis se repentit. Allah lui pardonna."},
9:{q:"Dans quelle sourate sont décrits les attributs des 'Ibad Ar-Rahman ?",opts:["Maryam (19)","Al-Furqan (25)","Ya-Sin (36)","Al-Mulk (67)"],ans:1,proof:"Sourate Al-Furqan (25:63-74) : liste des qualités des 'Ibad Ar-Rahman — humilité, prière de nuit, modération, invocation..."},
10:{q:"Qui a dit « Allahu Al-Musta'an » (Allah est Celui dont on implore le secours) ?",opts:["Yusuf","Yaqoub","Ibrahim","Ismail"],ans:1,proof:"Sourate Yusuf (12:18) : Yaqoub dit « fa sabrun jamilun wal-Llahu l-musta'an » après qu'on lui présenta la chemise ensanglantée de Yusuf."},
11:{q:"Quel est le numéro de la sourate Ash-Shura (La Consultation) ?",opts:["40","42","44","46"],ans:1,proof:"Ash-Shura est la 42ème sourate du Coran, révélée à La Mecque, composée de 53 versets."},
12:{q:"Combien de versets de prosternation (sajda) y a-t-il dans le Coran ?",opts:["11","13","15","17"],ans:2,proof:"Il y a 15 versets de sajda dans le Coran selon la majorité : dans les sourates 7, 13, 16, 17, 19, 22 (x2), 25, 27, 32, 38, 41, 53, 84 et 96."},
13:{q:"Quelle est la 2ème sourate révélée selon l'avis majoritaire des savants ?",opts:["Al-Muddathir (74)","Al-Qalam (68)","Al-Fatiha (1)","Al-Muzzammil (73)"],ans:1,proof:"Selon Ibn Abbas et la majorité des savants, Al-Qalam (68) est la 2ème sourate révélée, après Al-Alaq (96:1-5)."},
14:{q:"Dans quelle sourate Allah dit qu'une montagne se serait fendue par crainte d'Allah si le Coran y avait été révélé ?",opts:["Al-Waqi'a (56)","Al-Hashr (59)","Qaf (50)","Al-Kahf (18)"],ans:1,proof:"Sourate Al-Hashr (59:21) : « Si Nous avions fait descendre ce Coran sur une montagne, tu l'aurais vue s'humilier et se fendre par crainte d'Allah. »"},
15:{q:"Quelle sourate contient deux fois la basmala (Bismillah ir-Rahman ir-Rahim) ?",opts:["Al-Hadid (57)","An-Naml (27)","Al-Baqara (2)","Ya-Sin (36)"],ans:1,proof:"An-Naml (27) contient la basmala au verset 1 (début) et au verset 30 dans la lettre de Sulayman à Bilqis."},
16:{q:"Dans quelle sourate 'Issa (Jésus) annonce-t-il la venue du Prophète Muhammad ﷺ ?",opts:["Maryam (19)","As-Saff (61)","Al-Ma'idah (5)","Al-Qamar (54)"],ans:1,proof:"Sourate As-Saff (61:6) : 'Issa dit : « ...et annonçant la bonne nouvelle d'un Messager qui viendra après moi et dont le nom sera Ahmad. »"},
17:{q:"Quel est l'autre nom de Médine mentionné dans le Coran ?",opts:["Tayba","Yathrib","Dar al-Hijra","Madinat Rasul"],ans:1,proof:"Sourate Al-Ahzab (33:13) : « ...Ô gens de Yathrib, vous ne pouvez tenir... » C'est le seul endroit du Coran où Médine est appelée Yathrib."},
18:{q:"Combien de sourates portent le nom d'un prophète ?",opts:["5","6","7","8"],ans:1,proof:"6 sourates portent le nom d'un prophète : Yunus (10), Hud (11), Yusuf (12), Ibrahim (14), Muhammad (47), Nuh (71)."},
19:{q:"Dans quelle sourate Allah ordonne de dire la formule complète « A'oudhu billahi mina shaytan ir-rajim » avant de réciter le Coran ?",opts:["Al-Baqara (2)","An-Nahl (16)","Al-Isra (17)","Ya-Sin (36)"],ans:1,proof:"Sourate An-Nahl (16:98) : « Quand tu récites le Coran, demande la protection d'Allah contre le Shaytan maudit (rajim). »"},
20:{q:"Dans quelle sourate Allah dit qu'Il est « plus proche de l'homme que sa veine jugulaire » ?",opts:["Al-Baqara (2)","Qaf (50)","Al-Hadid (57)","Al-Waqi'a (56)"],ans:1,proof:"Sourate Qaf (50:16) : « Nous avons créé l'homme et Nous savons ce que son âme lui suggère. Et Nous sommes plus proche de lui que sa veine jugulaire. »"},
21:{q:"Dans quelle sourate Allah dit « quiconque place sa confiance en Allah, Il lui suffit » ?",opts:["Al-Baqara (2)","At-Talaq (65)","Al-Imran (3)","Az-Zumar (39)"],ans:1,proof:"Sourate At-Talaq (65:3) : « ...Et quiconque place sa confiance en Allah, Il lui suffit. Car Allah atteint ce qu'Il Se propose. »"},
22:{q:"Dans quelle sourate Allah dit « certes avec la difficulté vient la facilité » ?",opts:["Ad-Duha (93)","Ash-Sharh / Al-Inshirah (94)","Al-Buruj (85)","Al-Balad (90)"],ans:1,proof:"Sourate Ash-Sharh (94:5-6) : « Car avec la difficulté vient certes la facilité. Oui, avec la difficulté vient la facilité. » — répété deux fois."},
23:{q:"Dans quelle sourate Allah dit « ton Seigneur n'est point injuste envers Ses serviteurs » ?",opts:["Al-Baqara (2)","Fussilat (41)","Az-Zumar (39)","Al-Kahf (18)"],ans:1,proof:"Sourate Fussilat (41:46) : « Quiconque fait le bien, c'est pour lui-même... et ton Seigneur n'est point injuste envers Ses serviteurs. »"},
24:{q:"Dans quelle sourate Allah dit « Allah ne change pas l'état d'un peuple tant que celui-ci ne change pas ce qui est en lui-même » ?",opts:["Al-Baqara (2)","Ar-Ra'd (13)","Al-Anfal (8)","An-Nahl (16)"],ans:1,proof:"Sourate Ar-Ra'd (13:11) : « En vérité, Allah ne modifie point l'état d'un peuple tant que les individus qui le composent ne modifient pas ce qui est en eux-mêmes. »"},
25:{q:"Dans quelle sourate Allah dit « Ô Mes serviteurs qui avez commis des excès à votre propre détriment, ne désespérez pas de la miséricorde d'Allah » ?",opts:["Al-Baqara (2)","Az-Zumar (39)","An-Nisa (4)","Al-Imran (3)"],ans:1,proof:"Sourate Az-Zumar (39:53) : « Dis : Ô Mes serviteurs qui avez commis des excès à votre propre détriment, ne désespérez pas de la miséricorde d'Allah. Car Allah pardonne tous les péchés. »"},
26:{q:"Dans quel lieu le Prophète ﷺ et Abu Bakr se sont-ils cachés pendant trois jours lors de la Hijra ?",opts:["La grotte de Hira","La grotte de Thawr","La vallée de Mina","Le mont Uhud"],ans:1,proof:"Coran At-Tawba (9:40) : « ...quand ils étaient deux dans la grotte, quand il dit à son compagnon : Ne t'afflige pas, Allah est avec nous. » — La grotte de Thawr, au sud de La Mecque."},
27:{q:"Quel homme tua Hamza (r.a.) à Uhud avant de se convertir à l'Islam ?",opts:["Khabbab ibn al-Aratt","Wahshi ibn Harb","Jubayr ibn Mut'im","Ikrimah ibn Abi Jahl"],ans:1,proof:"Wahshi ibn Harb, lanceur de javelot mandaté par Hind bint Utba, tua Hamza ibn Abd al-Muttalib lors de la bataille d'Uhud (3H). Il se convertit plus tard à l'Islam. (Sahih Bukhari)"},
28:{q:"Quelle épouse du Prophète ﷺ était surnommée « Umm al-Masakin » (la mère des pauvres) pour sa grande générosité ?",opts:["Sawda bint Zam'a","Zaynab bint Khuzayma","Hafsa bint Umar","Umm Salama"],ans:1,proof:"Zaynab bint Khuzayma al-Hilaliya, connue pour sa générosité envers les pauvres. Elle mourut peu après son mariage avec le Prophète ﷺ."},
29:{q:"Quel fut le premier prophète à utiliser le qalam (la plume pour écrire) ?",opts:["Ibrahim (as)","Idris (as)","Adam (as)","Nuh (as)"],ans:1,proof:"Selon de nombreux savants dont Ibn Kathir, Idris (Hénoch) est le premier à avoir écrit avec la plume. Le Coran jure par le qalam dans Al-Qalam (68:1)."},
30:{q:"Quel prophète le Prophète Muhammad ﷺ a-t-il rencontré au 5ème ciel lors du Mi'raj ?",opts:["Issa (as)","Musa (as)","Harun (as)","Ibrahim (as)"],ans:2,proof:"Selon les hadiths authentiques (Bukhari & Muslim) : 1er ciel = Adam, 2ème = Yahya & Issa, 3ème = Yusuf, 4ème = Idris, 5ème = Harun, 6ème = Musa, 7ème = Ibrahim."},
31:{q:"Quel prophète a eu 99 femmes, souhaité un fils cavalier combattant pour chacune, mais oublié de dire « Inch'Allah » ?",opts:["Dawud (as)","Sulayman (as)","Yusuf (as)","Ibrahim (as)"],ans:1,proof:"Hadith Bukhari (3424) : Sulayman dit « Cette nuit je passerai par 99 femmes... » Il oublia de dire Inch'Allah — aucune n'enfanta sauf une, qui donna naissance à un enfant incomplet."},
32:{q:"Quel compagnon est surnommé « le détenteur du secret du Prophète ﷺ concernant les hypocrites » ?",opts:["Hudhayfa ibn al-Yaman","Abu Hurayra","Abdullah ibn Masoud","Salman al-Farisi"],ans:0,proof:"Hudhayfa ibn al-Yaman fut le seul compagnon à qui le Prophète ﷺ confia les noms des hypocrites de Médine. (Sahih Muslim)"},
33:{q:"Quel compagnon a tué son propre père lors de la bataille de Badr ?",opts:["Ali ibn Abi Talib","Abu Ubayda ibn al-Jarrah","Sa'd ibn Abi Waqqas","Az-Zubayr ibn al-Awwam"],ans:1,proof:"Abu Ubayda ibn al-Jarrah tua son père Jarrah ibn Abdullah lors de Badr. Suite à cela, Allah révéla Al-Mujadila (58:22)."},
34:{q:"Quel compagnon fut le premier à réciter le Coran publiquement à La Mecque malgré les persécutions des Quraysh ?",opts:["Bilal ibn Rabah","Abdullah ibn Masoud","Ammar ibn Yasir","Khabbab ibn al-Aratt"],ans:1,proof:"Abdullah ibn Masoud fut le premier à réciter le Coran à voix haute à la Kaaba devant les Quraysh, récitant Ar-Rahman (55). Il fut frappé mais continua. (Ibn Hisham, Sira)"},
35:{q:"Quel compagnon ansari fut désigné par le Prophète ﷺ comme « le meilleur réciteur du Coran » parmi les Ansar ?",opts:["Sa'd ibn Mu'adh","Ubayy ibn Ka'b","Muadh ibn Jabal","Zayd ibn Thabit"],ans:1,proof:"Le Prophète ﷺ dit : « Le meilleur réciteur du Coran parmi ma communauté est Ubayy ibn Ka'b. » (Tirmidhi, Hassan Sahih)."},
36:{q:"Quel compagnon refusa de quitter La Mecque pour rester auprès de sa mère polythéiste malgré les persécutions ?",opts:["Abu Hurayra","Ammar ibn Yasir","Sa'd ibn Abi Waqqas","Mus'ab ibn Umayr"],ans:2,proof:"Sa'd ibn Abi Waqqas refusa de quitter l'Islam malgré la grève de la faim de sa mère. Allah révéla Luqman (31:15)."},
37:{q:"Quel compagnon portait l'étendard lors de la conquête de La Mecque, avant que le Prophète ﷺ ne le lui retire en raison de ses paroles ?",opts:["Ali ibn Abi Talib","Umar ibn al-Khattab","Sa'd ibn Ubada","Az-Zubayr ibn al-Awwam"],ans:2,proof:"Sa'd ibn Ubada portait l'étendard des Ansar à la conquête de La Mecque (8H). Après avoir dit « Aujourd'hui est le jour de la bataille », le Prophète ﷺ lui retira l'étendard. (Ibn Hisham)"},
38:{q:"Quel compagnon a proposé de creuser la tranchée lors de la bataille du Fossé (Al-Khandaq) ?",opts:["Umar ibn al-Khattab","Salman al-Farisi","Ali ibn Abi Talib","Hudhayfa ibn al-Yaman"],ans:1,proof:"Salman al-Farisi proposa la stratégie de creuser une tranchée autour de Médine — tactique militaire connue en Perse mais inconnue des Arabes. (Ibn Hisham, Tabaqat Ibn Sa'd)"},
39:{q:"Quel compagnon est connu pour avoir lavé le corps du Prophète ﷺ après sa mort ?",opts:["Umar ibn al-Khattab","Abu Bakr as-Siddiq","Ali ibn Abi Talib","Uthman ibn Affan"],ans:2,proof:"Ali ibn Abi Talib lava le corps du Prophète ﷺ, assisté de al-Abbas, al-Fadl et Usama ibn Zayd. (Sahih Bukhari, Kitab al-Jana'iz)"},
40:{q:"Quel compagnon fut le dernier des 10 promis au Paradis (Al-Ashara al-Mubashshara) à mourir ?",opts:["Ali ibn Abi Talib","Az-Zubayr ibn al-Awwam","Sa'd ibn Abi Waqqas","Talha ibn Ubaydillah"],ans:2,proof:"Sa'd ibn Abi Waqqas mourut en l'an 55H à Al-Aqiq, près de Médine. Il fut le dernier des dix Compagnons promis au Paradis. (Ibn Abd al-Barr, Al-Isti'ab)"},
41:{q:"Selon quel madhab la consommation de viande de chameau annule-t-elle les ablutions ?",opts:["Maliki","Shafi'i","Hanbali","Hanafi"],ans:2,proof:"Seul le madhab Hanbali considère que manger de la viande de chameau annule le wudu, basé sur le hadith de Jabir ibn Samura (Muslim 360)."},
42:{q:"Selon quel madhab le simple fait de toucher une femme non-mahram annule-t-il les ablutions sans condition ?",opts:["Hanafi","Maliki","Shafi'i","Hanbali"],ans:2,proof:"Selon le madhab Shafi'i : tout contact peau à peau entre un homme et une femme non-mahram annule le wudu, basé sur Al-Ma'idah (5:6)."},
43:{q:"Selon quel madhab la basmala fait-elle partie intégrante de la Fatiha et est-elle obligatoire à réciter à voix haute ?",opts:["Hanafi","Maliki","Shafi'i","Hanbali"],ans:2,proof:"Le madhab Shafi'i considère la basmala comme un verset de la Fatiha. Elle est donc obligatoire (fard) dans la prière et se récite à voix haute en prière jahriyya."},
44:{q:"Selon quel madhab la zakat est-elle obligatoire sur les bijoux en or portés par les femmes ?",opts:["Shafi'i","Maliki","Hanbali","Hanafi"],ans:3,proof:"Le madhab Hanafi impose la zakat sur les bijoux en or et en argent, même portés et utilisés. Les trois autres madhabs exemptent généralement les bijoux portés."},
45:{q:"Quel est le premier des 4 imams des madhabs à avoir enseigné l'un des autres imams ?",opts:["Imam Malik","Imam Abu Hanifa","Imam Shafi'i","Imam Ahmad"],ans:0,proof:"Imam Malik (93-179H) a directement enseigné Imam Shafi'i (150-204H), qui lui-même a enseigné Imam Ahmad (164-241H). Abu Hanifa (80-150H) est le plus ancien mais n'a pas enseigné les autres."},
46:{q:"Qui est le plus âgé des 4 imams des madhabs ?",opts:["Imam Malik","Imam Abu Hanifa","Imam Shafi'i","Imam Ahmad"],ans:1,proof:"Imam Abu Hanifa est né en 80H (699 CE), Imam Malik en 93H, Imam Shafi'i en 150H et Imam Ahmad en 164H. Abu Hanifa est donc le doyen des quatre."},
47:{q:"Qui a écrit Riyad as-Salihin (Les Jardins des Vertueux) ?",opts:["Ibn Taymiyya","Ibn Hajar al-Asqalani","Imam An-Nawawi","Ibn Qudama"],ans:2,proof:"Riyad as-Salihin a été compilé par l'Imam Yahya ibn Sharaf An-Nawawi (631-676H), grand savant shafi'i de Syrie."},
48:{q:"Qui a écrit Majmu' al-Fatawa ?",opts:["Ibn Hajar al-Asqalani","Ibn Taymiyya","Ibn al-Qayyim","As-Suyuti"],ans:1,proof:"Majmu' al-Fatawa est le recueil des fatwas et écrits de Shaykh al-Islam Ibn Taymiyya (661-728H), compilé par son élève Ibn Qasim en 37 volumes."},
49:{q:"Quelle est la formule arabe utilisée pour exprimer qu'Allah s'est établi sur Son Trône ?",opts:["Allahu Akbar","Istawa 'ala al-'Arsh","Subhanahu wa Ta'ala","Fa'alun lima yurid"],ans:1,proof:"Istawa 'ala al-'Arsh (استوى على العرش) — mentionnée 7 fois dans le Coran, dont Al-A'raf (7:54), Ta-Ha (20:5), Al-Furqan (25:59)."},
50:{q:"Quelle personne fut la première martyre de l'Islam ?",opts:["Bilal ibn Rabah","Yasir ibn Amir","Sumayyah bint Khayyat","Khabbab ibn al-Aratt"],ans:2,proof:"Sumayyah bint Khayyat, mère d'Ammar ibn Yasir, fut tuée par Abu Jahl alors qu'elle refusait d'abjurer l'Islam. Elle est unanimement reconnue comme la première martyre de l'Islam. (Ibn Hisham, Sira)"}
};

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Quiz Coran en ligne sur le port ${PORT}`));
