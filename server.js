require('dotenv').config();
const express = require('express');
const { Bot, InlineKeyboard } = require('grammy');
const { Chess } = require('chess.js');
const Stockfish = require('stockfish');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const WEBAPP_URL = process.env.WEBAPP_URL || `http://localhost:${PORT}`;
const BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');
const DEV_LOGIN = process.env.ALLOW_DEV_LOGIN === 'true' && process.env.NODE_ENV !== 'production';
const STORE_PATH = path.join(__dirname, 'data', 'games.json');
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); }
  catch { return { games: {} }; }
}
let store = loadStore();
function saveStore() {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STORE_PATH);
}
function id() { return crypto.randomBytes(4).toString('hex').toUpperCase(); }
function verifyTelegramLogin(initData) {
  if (!BOT_TOKEN) return { reason: 'TOKEN_MISSING' };
  if (!initData) return { reason: 'HEADER_MISSING' };
  const params = new URLSearchParams(initData);
  const receivedHash = params.get('hash') || '';
  if (!/^[a-f0-9]{64}$/i.test(receivedHash)) return { reason: 'HASH_FORMAT' };
  params.delete('hash');
  params.sort();
  const checkString = [...params.entries()].map(([key, value]) => key + '=' + value).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secret).update(checkString).digest();
  if (!crypto.timingSafeEqual(hash, Buffer.from(receivedHash, 'hex'))) return { reason: 'SIGNATURE_MISMATCH' };
  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || Math.abs(Date.now()/1000 - authDate) > 86400) return { reason: 'SESSION_DATE' };
  try {
    const user = JSON.parse(params.get('user') || '{}');
    if (!Number.isSafeInteger(user.id) || user.id <= 0) return { reason: 'USER_MISSING' };
    return { player: { id: String(user.id), name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Игрок', username: user.username || '' } };
  } catch { return { reason: 'USER_FORMAT' }; }
}
function auth(req, res, next) {
  const { player, reason } = verifyTelegramLogin(req.get('x-telegram-init-data'));
  if (player) { req.player = player; return next(); }
  if (DEV_LOGIN) {
    const name = String(req.get('x-dev-name') || 'Игрок').slice(0, 40);
    req.player = { id: String(req.get('x-dev-id') || 'local-player'), name, username: '' };
    return next();
  }
  if (req.path === '/api/me') console.warn('[telegram-auth]', reason);
  return res.status(401).json({ error: 'Откройте игру через Telegram-бота.' });
}
function chessFor(game) {
  const chess = new Chess();
  if (game.moves.length) chess.loadPgn(game.pgn);
  return chess;
}
function stateFor(game, player) {
  const chess = chessFor(game);
  const color = game.mode === 'computer' ? (game.humanId === player.id ? game.humanColor : null) : game.white?.id === player.id ? 'w' : game.black?.id === player.id ? 'b' : null;
  return {
    id: game.id, status: game.status, fen: chess.fen(), pgn: chess.pgn(), turn: chess.turn(), color,
    white: game.white, black: game.black, moves: chess.history(),
    check: chess.isCheck(), checkmate: chess.isCheckmate(), draw: chess.isDraw(),
    drawOffer: game.drawOffer, result: game.result, mode: game.mode || 'friend', level: game.level || null, inviteUrl: BOT_USERNAME ? `https://t.me/${BOT_USERNAME}?start=${game.id}` : `${WEBAPP_URL}/?game=${game.id}`
  };
}
function gameForPlayer(gameId, player) {
  const game = store.games[String(gameId || '').toUpperCase()];
  if (!game) return { error: 'Партия не найдена.' };
  if (game.mode === 'computer' ? game.humanId !== player.id : ![game.white?.id, game.black?.id].includes(player.id)) return { error: 'Вы не участник этой партии.' };
  return { game };
}

let stockfishQueue = Promise.resolve();
const engineSettings = {
  easy: { skill: 0, time: 250 },
  medium: { skill: 8, time: 700 },
  hard: { skill: 16, time: 1400 }
};
let stockfishEngine = null;
let stockfishInit = null;
let stockfishPending = null;
function ensureStockfish() {
  if (stockfishInit) return stockfishInit;
  stockfishInit = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Stockfish initialization timed out')), 20000);
    try {
      stockfishEngine = Stockfish('lite-single', output => {
        const line = String(output).trim();
        if (/\buciok\b/.test(line)) {
          clearTimeout(timer);
          resolve();
        }
        const match = line.match(/\bbestmove\s+(\S+)/);
        if (match && stockfishPending) {
          const pending = stockfishPending;
          stockfishPending = null;
          clearTimeout(pending.timer);
          pending.resolve(match[1]);
        }
      });
      stockfishEngine.processCommand('uci');
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
  return stockfishInit;
}
async function searchWithStockfish(fen, level) {
  await ensureStockfish();
  return new Promise((resolve, reject) => {
    const settings = engineSettings[level] || engineSettings.medium;
    const pending = {
      resolve,
      reject,
      timer: setTimeout(() => {
        if (stockfishPending !== pending) return;
        stockfishPending = null;
        try { stockfishEngine.processCommand('stop'); } catch {}
        reject(new Error('Stockfish timed out'));
      }, 20000)
    };
    stockfishPending = pending;
    try {
      stockfishEngine.processCommand(`setoption name Skill Level value ${settings.skill}`);
      stockfishEngine.processCommand(`position fen ${fen}`);
      stockfishEngine.processCommand(`go movetime ${settings.time}`);
    } catch (error) {
      clearTimeout(pending.timer);
      stockfishPending = null;
      reject(error);
    }
  });
}
function getStockfishMove(fen, level) {
  const task = stockfishQueue.then(() => searchWithStockfish(fen, level));
  stockfishQueue = task.then(() => undefined, () => undefined);
  return task;
}
async function computerMove(game) {
  const chess = chessFor(game);
  if (chess.isGameOver()) return;
  const uci = await getStockfishMove(chess.fen(), game.level);
  if (!uci || uci === '(none)' || uci === '0000') {
    finishIfOver(game, chess);
    return;
  }
  const move = chess.move({ from: uci.slice(0,2), to: uci.slice(2,4), promotion: uci[4] || 'q' });
  if (!move) throw new Error(`Stockfish returned an illegal move: ${uci}`);
  game.pgn = chess.pgn(); game.moves = chess.history();
  finishIfOver(game, chess);
}
function finishIfOver(game, chess) {
  if (!chess.isGameOver()) return;
  game.status = 'finished';
  if (chess.isCheckmate() && game.mode === 'computer') {
    const winner = chess.turn() === 'w' ? 'b' : 'w';
    const computerColor = game.humanColor === 'w' ? 'b' : 'w';
    game.result = winner === computerColor ? 'Компьютер поставил мат!' : 'Ты поставил мат!';
  } else game.result = chess.isCheckmate() ? (chess.turn() === 'w' ? 'Победили чёрные матом' : 'Победили белые матом') : 'Ничья';
}

app.get('/api/me', auth, (req, res) => res.json({ player: req.player }));
app.post('/api/games', auth, async (req, res) => {
  const gameId = id();
  const mode = req.body.mode === 'computer' ? 'computer' : 'friend';
  const humanColor = req.body.side === 'black' ? 'b' : 'w';
  const computer = { id: 'computer', name: 'Компьютер', username: '' };
  const game = mode === 'computer' ? {
    id: gameId, mode, level: ['easy','medium','hard'].includes(req.body.level) ? req.body.level : 'medium',
    humanId: req.player.id, humanColor,
    white: humanColor === 'w' ? req.player : computer,
    black: humanColor === 'b' ? req.player : computer,
    status: 'active', pgn: '', moves: [], drawOffer: null, result: null, createdAt: Date.now()
  } : { id: gameId, mode, white: req.player, black: null, status: 'waiting', pgn: '', moves: [], drawOffer: null, result: null, createdAt: Date.now() };
  store.games[gameId] = game;
  if (mode === 'computer' && humanColor === 'b') {
    try { await computerMove(game); }
    catch (error) { console.error('Stockfish error:', error.message); delete store.games[gameId]; return res.status(503).json({ error: 'Stockfish не запустился. Попробуй ещё раз.' }); }
  }
  saveStore();
  res.json(stateFor(game, req.player));
});
app.get('/api/games/:id', auth, (req, res) => {
  const game = store.games[req.params.id.toUpperCase()];
  if (!game) return res.status(404).json({ error: 'Партия не найдена.' });
  res.json(stateFor(game, req.player));
});
app.post('/api/games/:id/join', auth, (req, res) => {
  const game = store.games[req.params.id.toUpperCase()];
  if (!game) return res.status(404).json({ error: 'Партия не найдена.' });
  if (game.mode === 'computer') return res.status(409).json({ error: 'Это партия против компьютера.' });
  if (game.white.id === req.player.id) return res.json(stateFor(game, req.player));
  if (game.black && game.black.id !== req.player.id) return res.status(409).json({ error: 'В этой партии уже есть второй игрок.' });
  if (!game.black) { game.black = req.player; game.status = 'active'; saveStore(); }
  res.json(stateFor(game, req.player));
});
app.post('/api/games/:id/move', auth, async (req, res) => {
  const found = gameForPlayer(req.params.id, req.player);
  if (found.error) return res.status(404).json({ error: found.error });
  const game = found.game;
  if (game.status !== 'active') return res.status(409).json({ error: 'Партия ещё не началась или уже завершена.' });
  const previousPgn = game.pgn;
  const previousMoves = game.moves;
  const chess = chessFor(game);
  const side = game.mode === 'computer' ? game.humanColor : game.white.id === req.player.id ? 'w' : 'b';
  if (chess.turn() !== side) return res.status(409).json({ error: 'Сейчас ход соперника.' });
  try {
    const move = chess.move({ from: req.body.from, to: req.body.to, promotion: req.body.promotion || 'q' });
    if (!move) return res.status(400).json({ error: 'Недопустимый ход.' });
    game.pgn = chess.pgn(); game.moves = chess.history();
    finishIfOver(game, chess);
    game.drawOffer = null;
    if (game.mode === 'computer' && game.status === 'active') {
      try { await computerMove(game); }
      catch (error) {
        console.error('Stockfish error:', error.message);
        game.pgn = previousPgn; game.moves = previousMoves; game.status = 'active'; game.result = null;
        saveStore();
        return res.status(503).json({ error: 'Stockfish не ответил. Позиция восстановлена — попробуй ход ещё раз.' });
      }
    }
    saveStore();
    res.json(stateFor(game, req.player));
  } catch { res.status(400).json({ error: 'Недопустимый ход.' }); }
});
app.post('/api/games/:id/action', auth, (req, res) => {
  const found = gameForPlayer(req.params.id, req.player);
  if (found.error) return res.status(404).json({ error: found.error });
  const game = found.game;
  if (game.status !== 'active') return res.status(409).json({ error: 'Партия не активна.' });
  const action = req.body.action;
  if (game.mode === 'computer' && action !== 'resign') return res.status(400).json({ error: 'Предложение ничьей доступно в партиях с человеком.' });
  if (action === 'resign') {
    game.status = 'finished'; game.result = game.mode === 'computer' ? 'Ты сдался. Компьютер победил.' : `${game.white.id === req.player.id ? 'Белые' : 'Чёрные'} сдались. Победа соперника.`;
  } else if (action === 'offer_draw') {
    game.drawOffer = req.player.id;
  } else if (action === 'accept_draw') {
    if (!game.drawOffer || game.drawOffer === req.player.id) return res.status(400).json({ error: 'Нет предложения ничьей от соперника.' });
    game.status = 'finished'; game.result = 'Ничья по соглашению';
  } else if (action === 'decline_draw') {
    if (game.drawOffer === req.player.id) return res.status(400).json({ error: 'Нельзя отклонить своё предложение.' });
    game.drawOffer = null;
  } else return res.status(400).json({ error: 'Неизвестное действие.' });
  saveStore(); res.json(stateFor(game, req.player));
});

if (BOT_TOKEN) {
  const bot = new Bot(BOT_TOKEN);
  const launch = new InlineKeyboard().webApp('♟ Открыть шахматы', WEBAPP_URL);
  bot.command('start', async ctx => {
    const gameId = ctx.match?.trim().toUpperCase();
    const url = gameId ? `${WEBAPP_URL}/?game=${encodeURIComponent(gameId)}` : WEBAPP_URL;
    const keyboard = new InlineKeyboard().webApp(gameId ? 'Присоединиться к партии' : 'Играть в шахматы', url);
    await ctx.reply(gameId ? `Вас пригласили в шахматы. Код партии: ${gameId}` : 'Добро пожаловать! Создайте партию и отправьте ссылку другу.', { reply_markup: keyboard });
  });
  bot.command('help', ctx => ctx.reply('Команды: /start — открыть шахматы; /start КОД — присоединиться к партии.'));
  bot.catch(err => console.error('Bot error:', err.message));
  bot.start({ onStart: info => console.log('[telegram-auth] bot @' + info.username) });
  console.log('Telegram bot polling started');
} else console.log('BOT_TOKEN is empty: web app runs without bot polling.');

app.listen(PORT, () => console.log(`Chess app listening on http://localhost:${PORT}`));
