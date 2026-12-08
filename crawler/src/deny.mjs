// Deny-list for anything the crawler might click or follow.
//
// Matching is case-insensitive and accent-insensitive. Latin-script terms
// match at a word start for buttons ("pay" matches "Payment") and as whole
// words for links ("Payments" is a page worth visiting, "Pay now" is not).
// CJK terms match as substrings, because those scripts have no spaces.

const LATIN_TERMS = [
  // English
  'save', 'send', 'delete', 'remove', 'pay', 'purchase', 'buy', 'checkout',
  'check out', 'place order', 'order now', 'publish', 'invite', 'submit',
  'confirm', 'archive', 'cancel', 'unsubscribe', 'subscribe', 'upgrade',
  'downgrade', 'refund', 'approve', 'reject', 'decline', 'deactivate',
  'disable', 'terminate', 'revoke', 'reset', 'transfer', 'withdraw',
  'add to cart', 'add to bag', 'sign out', 'log out', 'logout', 'signout',
  'destroy', 'discard', 'erase', 'wipe', 'sync now',
  'post comment', 'reply', 'resend', 'redeem', 'donate',
  // French
  'enregistrer', 'sauvegarder', 'envoyer', 'supprimer', 'retirer', 'payer',
  'acheter', 'commander', 'publier', 'inviter', 'soumettre', 'valider',
  'confirmer', 'archiver', 'annuler', 'resilier', 'se deconnecter',
  'deconnexion', 'rembourser', 'approuver',
  // Spanish
  'guardar', 'enviar', 'eliminar', 'borrar', 'quitar', 'pagar', 'comprar',
  'publicar', 'invitar', 'archivar', 'cancelar', 'reembolsar', 'aprobar',
  'cerrar sesion',
  // German
  'speichern', 'senden', 'loschen', 'löschen', 'entfernen', 'bezahlen',
  'kaufen', 'veroffentlichen', 'einladen', 'bestatigen', 'archivieren',
  'stornieren', 'kundigen', 'abmelden', 'erstatten', 'genehmigen',
  // Portuguese
  'salvar', 'excluir', 'remover', 'convidar', 'arquivar', 'reembolsar',
  'aprovar',
  // Italian
  'salva', 'invia', 'elimina', 'rimuovi', 'paga', 'acquista', 'pubblica',
  'invita', 'conferma', 'archivia', 'annulla', 'rimborsa', 'approva',
  // Dutch
  'opslaan', 'verzenden', 'verwijderen', 'betalen', 'kopen', 'publiceren',
  'uitnodigen', 'bevestigen', 'archiveren', 'annuleren', 'terugbetalen',
  'goedkeuren', 'uitloggen',
];

const CJK_TERMS = [
  '保存', '送信', '削除', '支払', '購入', '公開', '招待', '確認', '提交',
  '删除', '支付', '购买', '发布', '邀请', '确认', '取消', '退款', '发送',
  '送出', '刪除', '付款', '購買', '發布', '邀請', '저장', '삭제', '결제',
  '구매', '전송',
];

// Words that, inside a URL path, mean "this GET probably changes something".
// Applied to every link and to inventory-seeded routes before visiting.
const PATH_TERMS = [
  'logout', 'log-out', 'log_out', 'signout', 'sign-out', 'sign_out',
  'delete', 'destroy', 'remove', 'unsubscribe', 'deactivate', 'revoke',
  'confirm', 'approve', 'cancel', 'refund', 'publish', 'archive',
  'deconnexion', 'desconectar', 'abmelden', 'uitloggen',
];

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function build(terms, mode) {
  const out = [];
  for (const raw of terms) {
    const term = normalizeText(raw);
    if (!term) continue;
    const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(term);
    if (isCjk) {
      out.push({ term, test: (text) => text.includes(term) });
      continue;
    }
    const body = escapeRegex(term).replace(/ /g, '[\\s_-]+');
    const re = new RegExp(
      mode === 'word'
        ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`
        : `(?<![\\p{L}\\p{N}])${body}`,
      'u',
    );
    out.push({ term, test: (text) => re.test(text) });
  }
  return out;
}

const prefixMatchers = build([...LATIN_TERMS, ...CJK_TERMS], 'prefix');
const wordMatchers = build([...LATIN_TERMS, ...CJK_TERMS], 'word');
const pathMatchers = build(PATH_TERMS, 'word');

/**
 * Returns the first deny-list term found in `text`, or null.
 * mode 'prefix' is for buttons (strict), 'word' is for links (looser).
 */
export function matchDeny(text, mode = 'prefix') {
  const t = normalizeText(text);
  if (!t) return null;
  const list = mode === 'word' ? wordMatchers : prefixMatchers;
  for (const m of list) if (m.test(t)) return m.term;
  return null;
}

/** Checks the labels of an element: text, aria-label, title, value, name, id... */
export function denyElement(info, mode = 'prefix') {
  const fields = ['text', 'ariaLabel', 'title', 'value', 'alt', 'name', 'id', 'testId', 'action'];
  for (const f of fields) {
    const v = info[f];
    if (!v) continue;
    // Split identifiers like btn-delete or deleteButton into words first.
    const spaced = String(v).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
    const term = matchDeny(spaced, mode);
    if (term) return { term, field: f };
  }
  return null;
}

/** Checks a URL path for destructive words. */
export function denyPath(pathname) {
  let decoded = pathname;
  try { decoded = decodeURIComponent(pathname); } catch { /* keep raw */ }
  const t = normalizeText(decoded).replace(/\//g, ' ');
  for (const m of pathMatchers) if (m.test(t)) return m.term;
  return null;
}

export const DENY_LIST_SIZE = LATIN_TERMS.length + CJK_TERMS.length;
