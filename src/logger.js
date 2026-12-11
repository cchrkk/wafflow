import pino from 'pino';
import { Writable } from 'node:stream';

const level = process.env.LOG_LEVEL || 'info';
const pretty = String(process.env.LOG_PRETTY ?? 'true') !== 'false';

/**
 * Le ultime righe di log, tenute in memoria.
 *
 * Servono a due cose: leggere i log dal pannello invece che solo da
 * `docker logs`, e mostrare cosa ha scritto il programma durante un test a
 * vuoto — che altrimenti finisce solo nel terminale, dove non lo guarda
 * nessuno.
 */
const RING_MAX = 500;
const ring = [];

function voce(chunk) {
  const testo = String(chunk).trimEnd();
  if (!testo) return null;
  // pino scrive JSON: si tiene l'oggetto, così il pannello può mostrare i campi
  try {
    return JSON.parse(testo);
  } catch {
    return { msg: testo };
  }
}

const ringStream = new Writable({
  write(chunk, _enc, cb) {
    for (const line of String(chunk).split('\n')) {
      const v = voce(line);
      if (v) ring.push(v);
    }
    while (ring.length > RING_MAX) ring.shift();
    cb();
  },
});

/** Segnaposto: le righe scritte DA QUI in poi sono quelle di un test. */
export function markLogs() {
  return ring.length;
}

/** Le righe scritte dopo il segnaposto. */
export function logsSince(mark) {
  const quante = ring.length - mark;
  if (quante <= 0) return [];
  return ring.slice(-quante);
}

/** Le ultime `n` righe. */
export function recentLogs(n = 200) {
  return ring.slice(-Math.max(1, Math.min(RING_MAX, n)));
}

/**
 * Dove finisce il log. In modalità "pretty" una riga per evento, senza pid e
 * hostname — che a chi legge non dicono niente — e senza colori se l'output non
 * è un terminale: nel log di un container gli escape ANSI sono solo rumore.
 */
function destination() {
  if (!pretty) return process.stdout;
  try {
    return pino.transport({
      target: 'pino-pretty',
      options: {
        colorize: Boolean(process.stdout.isTTY),
        translateTime: 'HH:MM:ss',
        ignore: 'pid,hostname',
        singleLine: true,
      },
    });
  } catch {
    return process.stdout;
  }
}

export const logger = pino(
  { level },
  pino.multistream([{ stream: destination() }, { stream: ringStream }]),
);

/** Logger silenzioso per Baileys (evita il rumore di default). */
export const silentLogger = pino({ level: 'silent' });

/**
 * Le righe con cui Baileys dice che un messaggio non si è potuto leggere.
 *
 * Da Baileys 7 la decifratura non passa più da `libsignal` in JavaScript (che
 * stampava con `console.*`), ma dal core: il fallimento resta un `logger.error`
 * con l'oggetto del messaggio. È l'unico segnale affidabile che il messaggio
 * c'era e non lo abbiamo letto — quindi health.js lo intercetta da qui.
 */
const DECRYPT_MESSAGES = new Set([
  'failed to decrypt message',
  'failed to process sender key distribution message',
]);

let onDecryptFailure = null;

/** health.js registra qui il contatore: logger non importa health (ciclo). */
export function watchDecryptFailures(fn) {
  onDecryptFailure = typeof fn === 'function' ? fn : null;
}

/**
 * L'indirizzo della sessione, per aggregare i fallimenti.
 *
 * Baileys dà JID (`393...@s.whatsapp.net`, `198...:55@lid`) e per i gruppi
 * `sender` è la chat: meglio `author` (chi ha scritto davvero). Si tiene il
 * device, perché una sessione rotta è di solito un device solo.
 *
 * Pura apposta: si prova senza un socket.
 */
export function decryptAddress(record = {}) {
  const jid = record.author || record.sender || record.key?.participant || record.key?.remoteJid || '';
  return String(jid).split('@')[0] || '';
}

function decryptWatchStream() {
  return new Writable({
    write(chunk, _enc, cb) {
      if (onDecryptFailure) {
        for (const line of String(chunk).split('\n')) {
          const v = voce(line);
          if (v && DECRYPT_MESSAGES.has(v.msg)) onDecryptFailure(decryptAddress(v));
        }
      }
      cb();
    },
  });
}

/**
 * Il logger che si passa a Baileys.
 *
 * Normalmente deve tacere: le sue righe di debug sono migliaia. Ma quando
 * qualcosa non torna — messaggi che non si decifrano, retry, sessioni — quelle
 * righe sono l'unico modo per capire cosa sta succedendo. Con LOG_LEVEL=debug
 * passano; altrimenti si lasciano transitare solo gli errori, che servono al
 * contatore dei messaggi illeggibili e non vengono stampati.
 */
export const baileysLogger = pino(
  { level: level === 'debug' ? 'debug' : 'error' },
  pino.multistream([
    { level: 'error', stream: decryptWatchStream() },
    ...(level === 'debug' ? [{ stream: destination() }] : []),
  ]),
);

export function childLogger(name) {
  return logger.child({ mod: name });
}
