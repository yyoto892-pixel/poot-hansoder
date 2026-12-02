const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage,
  jidNormalizedUser,
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const DATA_FILE = path.join(__dirname, 'bot-data.json');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const DEFAULT_SETTINGS = {
  prayerCity: process.env.PRAYER_CITY || 'Cairo',
  prayerCountry: process.env.PRAYER_COUNTRY || 'Egypt',
  prayerMethod: 5,
  muteDurationMs: 60 * 1000,
  developerPhone: process.env.DEV_PHONE || '01280845552',
  developerName: process.env.DEV_NAME || 'HANSODER',
  developerChatLink: process.env.DEV_CHAT_LINK || 'https://wa.me/201280845552',
};

const DEV_MASTER_KEY = process.env.DEV_API_KEY || '01223054229Aa';
const ANIME_VIDEO_PATH = path.join(__dirname, 'anime.mp4');
const SALAWAT_INTERVAL_MS = 2 * 60 * 60 * 1000;

const DEFAULT_BAD_WORDS = [
  'كلب',
  'حمار',
  'غبي',
  'تافه',
  'خول',
  'عرص',
  'متناك',
  'متناكة',
  'شرموط',
  'شرموطة',
  'ابن الوسخة',
  'كس امك',
  'كس اختك',
  'لبوة',
  'يلعن',
];

const DEFAULT_EDITABLE_COMMANDS = {
  بنج: {
    label: 'بنج',
    folder: 'عامة',
    description: 'يختبر سرعة وجاهزية البوت',
    response: '⚡ شغال زي الفل ومستعد لأي أمر',
  },
  وقت: {
    label: 'وقت',
    folder: 'عامة',
    description: 'الوقت والتاريخ الآن',
    response: null,
  },
  قفل: {
    label: 'قفل جروب',
    folder: 'جروبات',
    description: 'قفل الجروب (الكتابة للمشرفين فقط)',
    response: '🔒 تم قفل الجروب (الكتابة للمشرفين فقط).',
  },
  فتح: {
    label: 'فتح جروب',
    folder: 'جروبات',
    description: 'فتح الجروب للجميع',
    response: '🔓 تم فتح الجروب للجميع.',
  },
  رابط: {
    label: 'رابط الجروب',
    folder: 'جروبات',
    description: 'رابط دعوة الجروب',
    response: null,
  },
  الجروب: {
    label: 'معلومات الجروب',
    folder: 'جروبات',
    description: 'معلومات الجروب',
    response: null,
  },
};

function sanitizePhone(rawPhone) {
  return String(rawPhone || '').replace(/\D/g, '');
}

function normalizeArabic(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[ًٌٍَُِّْـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadBotData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      return {
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
        devAccess: {
          granted: Boolean(parsed.devAccess?.granted),
          grantedAt: parsed.devAccess?.grantedAt || null,
        },
        prayerGroups: parsed.prayerGroups || {},
        dhikrGroups: parsed.dhikrGroups || {},
        antiBadWords: parsed.antiBadWords || {},
        warnings: parsed.warnings || {},
        badWords: Array.isArray(parsed.badWords) && parsed.badWords.length ? parsed.badWords : [...DEFAULT_BAD_WORDS],
        editableCommands: {
          ...DEFAULT_EDITABLE_COMMANDS,
          ...(parsed.editableCommands || {}),
        },
        customCommands: parsed.customCommands || {},
      };
    }
  } catch (e) {
    console.error('Error loading bot-data.json:', e.message);
  }
  return {
    settings: { ...DEFAULT_SETTINGS },
    devAccess: { granted: false, grantedAt: null },
    prayerGroups: {},
    dhikrGroups: {},
    antiBadWords: {},
    warnings: {},
    badWords: [...DEFAULT_BAD_WORDS],
    editableCommands: { ...DEFAULT_EDITABLE_COMMANDS },
    customCommands: {},
  };
}

function saveBotData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving bot-data.json:', e.message);
  }
}

const botData = loadBotData();
const activeSockets = new Map();
const mutedUsers = new Map();
const lastRiddleByChat = new Map();
const pendingDeveloperEdits = new Map();

function hasDeveloperPermission(req) {
  const providedKey = String(req.headers['x-dev-key'] || '');
  return Boolean(providedKey && providedKey === DEV_MASTER_KEY && botData.devAccess?.granted);
}

function isDeveloperSender(senderJid, sock, fromMe) {
  if (fromMe) return true;
  const devClean = sanitizePhone(botData.settings.developerPhone);
  const senderPhone = sanitizePhone((senderJid || '').split('@')[0]);
  const botPhone = sanitizePhone((sock?.user?.id || '').split('@')[0]);
  if (devClean && senderPhone && senderPhone.endsWith(devClean)) return true;
  if (botPhone && senderPhone && senderPhone === botPhone) return true;
  return false;
}

function formatBotReply(text) {
  const clean = String(text || '').trimEnd();
  return `${clean}\n\n༺✦ المـطـور : ${botData.settings.developerPhone} ✦༻`;
}

function styleEffect(title, body) {
  return `╔══════════════════════╗\n   ✨ *${title}* ✨\n╚══════════════════════╝\n${body}`;
}

function buildStandardBotMessage(text) {
  const formatted = formatBotReply(text);
  return [
    `👤 *${botData.settings.developerName}*`,
    `🔗 ${botData.settings.developerChatLink}`,
    '──────────────────────',
    formatted,
  ].join('\n');
}

async function sendBotText(sock, jid, text, extra = {}) {
  const fullMessage = buildStandardBotMessage(text);

  if (fs.existsSync(ANIME_VIDEO_PATH)) {
    try {
      const videoBuf = fs.readFileSync(ANIME_VIDEO_PATH);
      return await sock.sendMessage(jid, {
        video: videoBuf,
        caption: fullMessage,
        ...extra,
      });
    } catch (err) {
      console.error('[VIDEO SEND ERROR]', err.message);
    }
  }

  return await sock.sendMessage(jid, {
    text: fullMessage,
    ...extra,
  });
}

function resolveEditableCommandKey(inputName) {
  const clean = normalizeArabic(inputName)
    .replace(/^تعديل\s+/, '')
    .replace(/\s+جروب$/, '')
    .trim();

  if (!clean) return null;
  if (botData.editableCommands[clean]) return clean;

  for (const [key, item] of Object.entries(botData.editableCommands)) {
    const normLabel = normalizeArabic(item.label || '');
    const normDesc = normalizeArabic(item.description || '');
    if (normLabel === clean || normLabel.includes(clean) || normDesc.includes(clean)) {
      return key;
    }
  }
  return null;
}

function getAllFolderItems(folderKey) {
  const baseFolders = {
    عامة: [
      '✦ *. بنج* — يختبر سرعة وجاهزية البوت',
      '✦ *. وقت* — الوقت والتاريخ الآن',
      '✦ *. احسب [معادلة]* — آلة حاسبة',
      '✦ *. قرعة [أ / ب]* — اختيار عشوائي',
      '✦ *. اقتباس* — حكمة أو فرفشة',
    ],
    وسائط: [
      '✦ *. ملصق* — يحول الصورة لملصق',
      '✦ *. استيكر صوت* — يحول ريكورد/صوت لملصق صوتي',
    ],
    جروبات: [
      '✦ *. حماية تشغيل* / *. حماية قفل* — حماية الشتايم (3 تحذيرات + ميوت)',
      '✦ *. تصفير @عضو* — يصفّر تحذيرات شخص',
      '✦ *. تحذيرات @عضو* — يعرض عدد تحذيرات شخص',
      '✦ *. طرد @عضو* — يطرد عضو من الجروب',
      '✦ *. ترقية @عضو* / *. تخفيض @عضو* — ترقية أو تخفيض إشراف',
      '✦ *. منشن [رسالة]* — منشن جماعي لأعضاء الجروب',
      '✦ *. قفل* / *. فتح* — قفل أو فتح الجروب',
      '✦ *. رابط* — رابط دعوة الجروب',
      '✦ *. الجروب* — معلومات الجروب',
    ],
    اسلاميات: [
      '✦ *. صلاة* — يعرض مواقيت الصلاة النهاردة',
      '✦ *. صلاة تشغيل* / *. صلاة قفل* — تفعيل أو قفل تذكير الصلاة',
      '✦ *. اذكار تشغيل* / *. اذكار قفل* — الصلاة على النبي ﷺ وأدعية كل ساعة',
    ],
    العاب: [
      '✦ *. حجر [حجرة/ورقة/مقص]* — لعبة حجرة ورقة مقص',
      '✦ *. نرد* — رمي زهر النرد',
      '✦ *. عملة* — ملك أو كتابة',
      '✦ *. فزورة* ثم *. اجابة* — فوازير وحلها',
      '✦ *. تحدي* — تحدي عشوائي في الجروب',
      '✦ *. نسبة [موضوع]* — مقياس نسبة عشوائي',
    ],
  };

  const lines = [...(baseFolders[folderKey] || [])];

  for (const [cmdKey, item] of Object.entries(botData.editableCommands)) {
    if (item.folder === folderKey && item.description) {
      const idx = lines.findIndex((l) => normalizeArabic(l).includes(`. ${normalizeArabic(cmdKey)}`));
      const updatedLine = `✦ *. ${cmdKey}* — ${item.description}`;
      if (idx !== -1) lines[idx] = updatedLine;
    }
  }

  for (const [customCmd, customData] of Object.entries(botData.customCommands)) {
    if (customData.folder === folderKey) {
      lines.push(`✦ *. ${customCmd}* — ${customData.description || customData.reply}`);
    }
  }

  return lines;
}

const DEVELOPER_COMMANDS_LIST = [
  '✦ *. مطور* — فتح فولدر المطور وإدارة الأوامر',
  '✦ *. تعديل اوامر* — عرض قائمة الأوامر القابلة للتعديل',
  '✦ *. تعديل [اسم الأمر]* — بدء تعديل أمر محدد',
  '✦ *. اضافة امر [الاسم] | [الفولدر] | [الرد]* — إضافة أمر جديد',
  '✦ *. حذف امر [الاسم]* — حذف أمر مضاف',
  '✦ *. الغاء* — إلغاء التعديل الحالي',
  '✦ *. استخراج* — استخراج "عرض لمرة واحدة" في الخاص',
  '✦ *. جلسات* — عرض الجلسات النشطة',
  '✦ *. فصل [رقم]* — فصل وحذف جلسة',
];

async function sendCommandsMenu(sock, jid, selectedFolderKey = '') {
  const normalizedKey = normalizeArabic(selectedFolderKey);
  if (normalizedKey && getAllFolderItems(normalizedKey).length > 0) {
    const folderTitleMap = {
      عامة: '📁 فولدر الأوامر العامة',
      وسائط: '📁 فولدر الوسائط',
      جروبات: '📁 فولدر إدارة الجروبات والحماية',
      اسلاميات: '📁 فولدر الصلاة والأذكار',
      العاب: '📁 فولدر الألعاب والتسلية',
    };
    await sendBotText(sock, jid, styleEffect(folderTitleMap[normalizedKey], getAllFolderItems(normalizedKey).join('\n')));
    return;
  }

  const foldersOverview = [
    '📂 *اختر الفولدر اللي عايز تفتحه:*',
    '1️⃣ *. اوامر عامة*',
    '2️⃣ *. اوامر وسائط*',
    '3️⃣ *. اوامر جروبات*',
    '4️⃣ *. اوامر اسلاميات*',
    '5️⃣ *. اوامر العاب*',
  ].join('\n');

  try {
    await sock.sendMessage(jid, {
      text: formatBotReply(styleEffect('قائمة الفولدرات والأوامر', foldersOverview)),
      footer: `${botData.settings.developerName} • ${botData.settings.developerChatLink}`,
      title: '📂 فولدرات الأوامر',
      buttonText: 'فتح الفولدرات',
      sections: [
        {
          title: 'اختر فولدر الأوامر',
          rows: [
            { title: '📁 الأوامر العامة', rowId: '. اوامر عامة', description: 'بنج، وقت، احسب، قرعة، اقتباس' },
            { title: '📁 الوسائط', rowId: '. اوامر وسائط', description: 'ملصق، استيكر صوت' },
            { title: '📁 إدارة الجروبات', rowId: '. اوامر جروبات', description: 'حماية، طرد، ترقية، منشن، قفل/فتح' },
            { title: '📁 الصلاة والأذكار', rowId: '. اوامر اسلاميات', description: 'مواقيت الصلاة، الأذكار والأدعية' },
            { title: '📁 الألعاب والتسلية', rowId: '. اوامر العاب', description: 'حجر، نرد، عملة، فزورة، تحدي، نسبة' },
          ],
        },
      ],
    });
  } catch {
    await sendBotText(sock, jid, styleEffect('قائمة الفولدرات والأوامر', foldersOverview));
  }
}

const SALAWAT_MESSAGES = [
  'اللَّهُمَّ صَلِّ وَسَلِّمْ وَبَارِكْ عَلَى نَبِيِّنَا مُحَمَّدٍ ﷺ 🤍',
  'أكثروا من الصلاة على النبي ﷺ فإن صلاتكم معروضة عليه ﷺ',
  'اللَّهُمَّ صَلِّ عَلَى مُحَمَّدٍ وَعَلَى آلِ مُحَمَّدٍ كَمَا صَلَّيْتَ عَلَى إِبْرَاهِيمَ وَعَلَى آلِ إِبْرَاهِيمَ إِنَّكَ حَمِيدٌ مَجِيدٌ ﷺ',
];

const HOURLY_DUAS = [
  '🤲 *دعاء الساعة:*\nاللَّهُمَّ إِنِّي أَسْأَلُكَ عِلْمًا نَافِعًا، وَرِزْقًا طَيِّبًا، وَعَمَلًا مُتَقَبَّلًا.',
  '🤲 *دعاء الساعة:*\nرَبَّنَا آتِنَا فِي الدُّنْيَا حَسَنَةً وَفِي الْآخِرَةِ حَسَنَةً وَقِنَا عَذَابَ النَّارِ.',
  '🤲 *دعاء الساعة:*\nاللَّهُمَّ اغْفِرْ لِي، وَارْحَمْنِي، وَاهْدِنِي، وَعَافِنِي، وَارْزُقْنِي.',
  '🤲 *دعاء الساعة:*\nيَا حَيُّ يَا قَيُّومُ بِرَحْمَتِكَ أَسْتَغِيثُ، أَصْلِحْ لِي شَأْنِي كُلَّهُ وَلَا تَكِلْنِي إِلَى نَفْسِي طَرْفَةَ عَيْنٍ.',
  '🤲 *دعاء الساعة:*\nاللَّهُمَّ إِنِّي أَعُوذُ بِكَ مِنَ الْهَمِّ وَالْحَزَنِ، وَالْعَجْزِ وَالْكَسَلِ، وَالْبُخْلِ وَالْجُبْنِ، وَضَلَعِ الدَّيْنِ وَغَلَبَةِ الرِّجَالِ.',
  '🤲 *دعاء الساعة:*\nاللَّهُمَّ أَعِنِّي عَلَى ذِكْرِكَ، وَشُكْرِكَ، وَحُسْنِ عِبَادَتِكَ.',
];

const QUOTES_LIST = [
  '💡 *حكمة:* اللي يبدأ صح ويكمل بثبات يوصل مهما طال الطريق.',
  '😄 *فرفشة:* أنا مش كسول، أنا في وضع توفير الطاقة لحد ما ييجي الشغل المهم.',
  '💡 *حكمة:* الكلمة الطيبة أثرها بيفضل حتى بعد ما الكلام يخلص.',
  '😄 *فرفشة:* لما تيجي تذاكر أو تشتغل وفجأة تفتكر إنك محتاج ترتب الأوضة كلها.',
  '💡 *حكمة:* هدوء الأعصاب نص الحل، والنص التاني إنك متستعجلش.',
];

const RIDDLES_LIST = [
  { q: '🧩 *فزورة:* حاجة بتمشي قدامك ومش بتشوفها، وليها صوت ومش بتتكلم؟', a: 'الهواء / النَسيم' },
  { q: '🧩 *فزورة:* كل ما يزيد ينقص، إيه هو؟', a: 'العمر' },
  { q: '🧩 *فزورة:* ليه أسنان ومش بيعض؟', a: 'المشط' },
  { q: '🧩 *فزورة:* بيتفتح ويتقفل من غير مفتاح؟', a: 'البيض' },
];

const CHALLENGES_LIST = [
  '🎯 ابعت أطرف صورة أو ميم عندك في الجروب دلوقتي.',
  '🎯 اكتب جملة كاملة من غير حرف (الألف) أو حرف (اللام).',
  '🎯 اعترف بأغرب أكلة بتحبها أو أطرف موقف حصلك الأسبوع ده.',
  '🎯 غير اسمك أو حالتك لمدة 10 دقايق لعبارة يختارها الجروب.',
];

let cachedPrayerDate = '';
let cachedPrayerTimings = null;
let lastNotifiedPrayerKey = '';
let lastHourlyDuaKey = '';
let duaIndex = 0;
let salawatIndex = 0;

const PRAYER_NAMES_AR = {
  Fajr: 'الفجر',
  Dhuhr: 'الظهر',
  Asr: 'العصر',
  Maghrib: 'المغرب',
  Isha: 'العشاء',
};

function broadcastToEnabledGroups(groupMap, text) {
  if (activeSockets.size === 0) return;
  for (const [, sock] of activeSockets.entries()) {
    for (const [groupJid, enabled] of Object.entries(groupMap)) {
      if (enabled && groupJid.endsWith('@g.us')) {
        sendBotText(sock, groupJid, text).catch(() => {});
      }
    }
  }
}

async function getTodayPrayerTimings() {
  const now = new Date();
  const dateKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (cachedPrayerDate === dateKey && cachedPrayerTimings) {
    return cachedPrayerTimings;
  }

  try {
    const url = `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(
      botData.settings.prayerCity
    )}&country=${encodeURIComponent(botData.settings.prayerCountry)}&method=${botData.settings.prayerMethod}`;
    const res = await fetch(url);
    const json = await res.json();
    if (json?.data?.timings) {
      cachedPrayerDate = dateKey;
      cachedPrayerTimings = json.data.timings;
      return cachedPrayerTimings;
    }
  } catch (err) {
    console.error('Prayer API fetch error:', err.message);
  }
  return cachedPrayerTimings;
}

setInterval(async () => {
  if (activeSockets.size === 0) return;

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const currentHHMM = `${hh}:${mm}`;
  const todayStr = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;

  const timings = await getTodayPrayerTimings();
  if (timings) {
    for (const [key, arName] of Object.entries(PRAYER_NAMES_AR)) {
      const rawTime = String(timings[key] || '').slice(0, 5);
      if (rawTime === currentHHMM) {
        const notifyId = `${todayStr}-${key}`;
        if (lastNotifiedPrayerKey !== notifyId) {
          lastNotifiedPrayerKey = notifyId;
          const messageText = `🕌 *حان الآن موعد أذان ${arName}* (${rawTime})\nتقبل الله منا ومنكم صالح الأعمال 🤍`;
          broadcastToEnabledGroups(botData.prayerGroups, messageText);
        }
      }
    }
  }

  if (mm === '00') {
    const hourKey = `${todayStr}-${hh}`;
    if (lastHourlyDuaKey !== hourKey) {
      lastHourlyDuaKey = hourKey;
      const dua = HOURLY_DUAS[duaIndex % HOURLY_DUAS.length];
      duaIndex += 1;
      broadcastToEnabledGroups(botData.dhikrGroups, dua);
    }
  }
}, 30 * 1000);

setInterval(() => {
  if (activeSockets.size === 0) return;
  const msg = SALAWAT_MESSAGES[salawatIndex % SALAWAT_MESSAGES.length];
  salawatIndex += 1;
  broadcastToEnabledGroups(botData.dhikrGroups, msg);
}, SALAWAT_INTERVAL_MS);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function containsBadWord(text) {
  if (!text) return false;
  const normalized = normalizeArabic(text);
  return (botData.badWords || []).some((word) => {
    const cleanWord = normalizeArabic(word);
    return cleanWord && normalized.includes(cleanWord);
  });
}

async function isGroupAdmin(sock, groupJid, userJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const participant = meta.participants.find((p) => p.id === userJid);
    return Boolean(participant && (participant.admin === 'admin' || participant.admin === 'superadmin'));
  } catch {
    return false;
  }
}

function muteUserForOneMinute(groupJid, userJid) {
  const duration = Number(botData.settings.muteDurationMs) || 60 * 1000;
  const key = `${groupJid}:${userJid}`;
  mutedUsers.set(key, Date.now() + duration);
  setTimeout(() => {
    const exp = mutedUsers.get(key);
    if (exp && Date.now() >= exp) mutedUsers.delete(key);
  }, duration + 500);
}

function isUserMuted(groupJid, userJid) {
  const key = `${groupJid}:${userJid}`;
  const exp = mutedUsers.get(key);
  if (!exp) return false;
  if (Date.now() > exp) {
    mutedUsers.delete(key);
    return false;
  }
  return true;
}

function parseDotSpaceCommand(rawText) {
  const trimmed = String(rawText || '').trim();
  const match = trimmed.match(/^\.\s*(.+)$/);
  if (!match) return null;

  const body = match[1].trim();
  const rest = body.split(/\s+/);
  return {
    cmd: normalizeArabic(rest[0] || ''),
    arg: normalizeArabic(rest[1] || ''),
    restText: body.slice((rest[0] || '').length).trim(),
  };
}

function getTargetUserJid(msg) {
  return (
    msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] ||
    msg.message?.extendedTextMessage?.contextInfo?.participant ||
    null
  );
}

function unwrapAnyMessage(container) {
  let current = container;
  let guard = 0;

  while (current && guard < 8) {
    guard += 1;
    if (current.ephemeralMessage?.message) { current = current.ephemeralMessage.message; continue; }
    if (current.viewOnceMessage?.message) { current = current.viewOnceMessage.message; continue; }
    if (current.viewOnceMessageV2?.message) { current = current.viewOnceMessageV2.message; continue; }
    if (current.viewOnceMessageV2Extension?.message) { current = current.viewOnceMessageV2Extension.message; continue; }
    if (current.documentWithCaptionMessage?.message) { current = current.documentWithCaptionMessage.message; continue; }
    break;
  }

  return current || null;
}

function extractMediaForExtraction(mediaContainer) {
  const unwrapped = unwrapAnyMessage(mediaContainer);
  if (!unwrapped) return null;

  if (unwrapped.imageMessage) {
    return { kind: 'image', content: unwrapped.imageMessage, caption: unwrapped.imageMessage.caption || '' };
  }
  if (unwrapped.videoMessage) {
    return { kind: 'video', content: unwrapped.videoMessage, caption: unwrapped.videoMessage.caption || '' };
  }
  return null;
}

async function downloadBufferFromContent(content, mediaType) {
  const stream = await downloadContentFromMessage(content, mediaType);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function safeEvalMath(expr) {
  const cleaned = String(expr || '').replace(/\s+/g, '');
  if (!cleaned || !/^[0-9+\-*/().%]+$/.test(cleaned)) return null;
  try {
    const result = Function(`"use strict"; return (${cleaned});`)();
    if (typeof result !== 'number' || !Number.isFinite(result)) return null;
    return result;
  } catch {
    return null;
  }
}

async function startSession(phone, requestPairing = false) {
  const cleanPhone = sanitizePhone(phone);
  if (!cleanPhone || cleanPhone.length < 7) {
    throw new Error('رقم الهاتف غير صالح. اكتب الرقم بالرمز الدولي بدون أصفار بادئة أو علامة +');
  }

  if (activeSockets.has(cleanPhone) && !requestPairing) {
    return { sock: activeSockets.get(cleanPhone), pairingCode: null };
  }

  const sessionPath = path.join(SESSIONS_DIR, cleanPhone);
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
  });

  activeSockets.set(cleanPhone, sock);
  sock.ev.on('creds.update', saveCreds);

  let pairingCode = null;
  if (requestPairing && !sock.authState.creds.registered) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    pairingCode = await sock.requestPairingCode(cleanPhone);
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      console.log(`[+] Connected session: ${cleanPhone}`);
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      activeSockets.delete(cleanPhone);

      if (loggedOut) {
        fs.rmSync(sessionPath, { recursive: true, force: true });
      } else {
        setTimeout(() => {
          startSession(cleanPhone, false).catch((err) =>
            console.error(`Reconnect error (${cleanPhone}):`, err.message)
          );
        }, 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const msg = messages?.[0];
    if (!msg || !msg.message) return;

    const cleanMsg = unwrapAnyMessage(msg.message) || msg.message;
    const selectedRowId =
      cleanMsg.listResponseMessage?.singleSelectReply?.selectedRowId ||
      cleanMsg.buttonsResponseMessage?.selectedButtonId ||
      '';

    const rawTextCheck =
      selectedRowId ||
      cleanMsg.conversation ||
      cleanMsg.extendedTextMessage?.text ||
      cleanMsg.imageMessage?.caption ||
      cleanMsg.videoMessage?.caption ||
      '';

    const remoteJid = msg.key.remoteJid;
    const isGroup = remoteJid.endsWith('@g.us');
    const senderJid = isGroup
      ? msg.key.participant || msg.key.remoteJid
      : msg.key.fromMe && sock?.user?.id
      ? jidNormalizedUser(sock.user.id)
      : remoteJid;

    const text = String(rawTextCheck || '');
    const isDevUser = isDeveloperSender(senderJid, sock, Boolean(msg.key.fromMe));
    const editSessionKey = `${remoteJid}:${senderJid}`;

    if (text.includes(`༺✦ المـطـور : ${botData.settings.developerPhone} ✦༻`)) {
      return;
    }

    if (isDevUser && pendingDeveloperEdits.has(editSessionKey) && !text.trim().startsWith('.')) {
      const pending = pendingDeveloperEdits.get(editSessionKey);
      const newVal = text.trim();
      if (!newVal) return;

      const targetItem = botData.editableCommands[pending.targetKey];
      if (targetItem) {
        targetItem.description = newVal;
        if (targetItem.response !== null) targetItem.response = newVal;
        saveBotData(botData);
      }
      pendingDeveloperEdits.delete(editSessionKey);

      await sendBotText(
        sock,
        remoteJid,
        styleEffect('تم التعديل بنجاح', `✅ تم حفظ التعديل على *${pending.targetLabel}*:\n"${newVal}"`)
      );
      return;
    }

    if (msg.key.fromMe && !text.trim().startsWith('.')) {
      return;
    }

    console.log(`[MSG] type=${type} from=${remoteJid} sender=${senderJid} fromMe=${Boolean(msg.key.fromMe)} text="${text}"`);

    if (isGroup && !msg.key.fromMe && isUserMuted(remoteJid, senderJid)) {
      try { await sock.sendMessage(remoteJid, { delete: msg.key }); } catch {}
      return;
    }

    if (isGroup && !msg.key.fromMe && botData.antiBadWords[remoteJid] !== false && containsBadWord(text)) {
      const senderIsAdmin = await isGroupAdmin(sock, remoteJid, senderJid);
      if (!senderIsAdmin) {
        try { await sock.sendMessage(remoteJid, { delete: msg.key }); } catch {}

        if (!botData.warnings[remoteJid]) botData.warnings[remoteJid] = {};
        const currentWarn = (botData.warnings[remoteJid][senderJid] || 0) + 1;
        botData.warnings[remoteJid][senderJid] = currentWarn;
        saveBotData(botData);

        muteUserForOneMinute(remoteJid, senderJid);
        const senderTag = `@${senderJid.split('@')[0]}`;

        if (currentWarn >= 3) {
          botData.warnings[remoteJid][senderJid] = 0;
          saveBotData(botData);

          await sendBotText(
            sock,
            remoteJid,
            styleEffect('تحذير أخير 3/3', `🚫 العضو ${senderTag}\nتم تميوتك لمدة دقيقة واحدة وهيتحذف أي كلام تبعته خلالها (واتصفر عداد التحذيرات).`),
            { mentions: [senderJid] }
          );
        } else {
          await sendBotText(
            sock,
            remoteJid,
            styleEffect(`تحذير ${currentWarn}/3`, `⚠️ العضو ${senderTag}\nبلاش قلة أدب في الجروب. تم تميوتك لمدة دقيقة واحدة وهيتحذف كلامك خلالها.`),
            { mentions: [senderJid] }
          );
        }
        return;
      }
    }

    const parsed = parseDotSpaceCommand(text);
    if (!parsed) return;

    const { cmd, arg, restText } = parsed;

    const isDeveloperCommand =
      cmd === 'مطور' ||
      (cmd === 'اوامر' && arg === 'مطور') ||
      (cmd === 'تعديل' && arg === 'اوامر') ||
      cmd === 'تعديل' ||
      (cmd === 'اضافه' && arg === 'امر') ||
      (cmd === 'حذف' && arg === 'امر') ||
      cmd === 'الغاء' ||
      cmd === 'استخراج' ||
      cmd === 'جلسات' ||
      cmd === 'فصل';

    if (isDeveloperCommand && !isDevUser) {
      await sendBotText(sock, remoteJid, 'انت لست مطور');
      return;
    }

    const groupOnlyCommands = new Set([
      'اذكار', 'حمايه', 'تصفير', 'تحذيرات', 'طرد', 'ترقيه', 'تخفيض', 'منشن', 'قفل', 'فتح', 'رابط', 'الجروب',
    ]);

    const isGroupOnlyCall =
      !isGroup &&
      (groupOnlyCommands.has(cmd) || (cmd === 'صلاه' && (arg === 'تشغيل' || arg === 'قفل')) || cmd === 'تحدي');

    if (isGroupOnlyCall) {
      await sendBotText(sock, remoteJid, 'لازم جروب');
      return;
    }

    try {
      if (cmd === 'مطور' || (cmd === 'اوامر' && arg === 'مطور')) {
        await sendBotText(sock, remoteJid, styleEffect('فولدر المطور الخاص', DEVELOPER_COMMANDS_LIST.join('\n')));
      } else if (cmd === 'الغاء') {
        pendingDeveloperEdits.delete(editSessionKey);
        await sendBotText(sock, remoteJid, styleEffect('إلغاء', '✅ تم إلغاء عملية التعديل.'));
      } else if (cmd === 'تعديل' && arg === 'اوامر') {
        const listLines = Object.entries(botData.editableCommands).map(
          ([key, item]) => `• *${item.label}* (${key}) — ${item.description}`
        );
        await sendBotText(
          sock,
          remoteJid,
          styleEffect('قائمة الأوامر القابلة للتعديل', [...listLines, '', 'للتعديل اكتب: *. تعديل [اسم الأمر]*'].join('\n'))
        );
      } else if (cmd === 'تعديل') {
        const targetKey = resolveEditableCommandKey(restText);
        if (!targetKey) {
          await sendBotText(sock, remoteJid, styleEffect('تعديل أمر', 'اكتب اسم الأمر صح، مثلاً: *. تعديل قفل جروب*'));
          return;
        }
        const item = botData.editableCommands[targetKey];
        pendingDeveloperEdits.set(editSessionKey, { targetKey, targetLabel: item.label });
        await sendBotText(
          sock,
          remoteJid,
          styleEffect(`تعديل: ${item.label}`, `النص الحالي: ${item.response || item.description}\n\nاكتب النص الجديد في رسالة عادية أو *. الغاء*.`)
        );
      } else if (cmd === 'اضافه' && arg === 'امر') {
        const rawAfter = restText.replace(/^امر\s+/i, '');
        const parts = rawAfter.split('|').map((s) => s.trim());
        const newCmdName = normalizeArabic(parts[0] || '');
        const newFolder = normalizeArabic(parts[1] || 'عامة');
        const newReply = parts[2] || '';
        if (!newCmdName || !newReply) {
          await sendBotText(sock, remoteJid, styleEffect('إضافة أمر جديد', '*. اضافة امر [الاسم] | [الفولدر] | [الرد]*'));
          return;
        }
        const validFolder = ['عامة', 'وسائط', 'جروبات', 'اسلاميات', 'العاب'].includes(newFolder) ? newFolder : 'عامة';
        botData.customCommands[newCmdName] = { folder: validFolder, description: newReply, reply: newReply };
        saveBotData(botData);
        await sendBotText(sock, remoteJid, styleEffect('تمت الإضافة', `✅ تم إضافة الأمر *. ${newCmdName}* في فولدر *${validFolder}*.`));
      } else if (cmd === 'حذف' && arg === 'امر') {
        const targetCmd = normalizeArabic(restText.replace(/^امر\s+/i, ''));
        if (!targetCmd || !botData.customCommands[targetCmd]) {
          await sendBotText(sock, remoteJid, styleEffect('حذف أمر', 'اكتب اسم أمر مضاف صحيح.'));
          return;
        }
        delete botData.customCommands[targetCmd];
        saveBotData(botData);
        await sendBotText(sock, remoteJid, styleEffect('تم الحذف', `🗑️ تم حذف الأمر *. ${targetCmd}*.`));
      } else if (cmd === 'جلسات') {
        const list = [...activeSockets.entries()].map(([ph, s]) => `• ${ph} (${s?.user?.id ? 'متصل' : 'غير متصل'})`);
        await sendBotText(sock, remoteJid, styleEffect('الجلسات النشطة', list.length ? list.join('\n') : 'لا توجد جلسات نشطة حالياً.'));
      } else if (cmd === 'فصل') {
        const targetPhone = sanitizePhone(restText || arg);
        if (!targetPhone) {
          await sendBotText(sock, remoteJid, styleEffect('فصل جلسة', 'اكتب الرقم بعد الأمر.'));
          return;
        }
        const existingSock = activeSockets.get(targetPhone);
        if (existingSock) {
          try { existingSock.end(new Error('Disconnected by developer')); } catch {}
          activeSockets.delete(targetPhone);
        }
        const sessionPath = path.join(SESSIONS_DIR, targetPhone);
        if (fs.existsSync(sessionPath)) fs.rmSync(sessionPath, { recursive: true, force: true });
        await sendBotText(sock, remoteJid, styleEffect('فصل جلسة', `✅ تم فصل وحذف الجلسة ${targetPhone}.`));
      } else if (cmd === 'بنج') {
        await sendBotText(sock, remoteJid, styleEffect('حالة البوت', botData.editableCommands.بنج?.response || '⚡ شغال زي الفل ومستعد لأي أمر'));
      } else if (cmd === 'اوامر') {
        await sendCommandsMenu(sock, remoteJid, arg);
      } else if (cmd === 'ملصق' || cmd === 'ستيكر') {
        if (arg === 'صوت') {
          const quotedAudio = unwrapAnyMessage(cleanMsg.extendedTextMessage?.contextInfo?.quotedMessage)?.audioMessage || cleanMsg.audioMessage;
          if (!quotedAudio) {
            await sendBotText(sock, remoteJid, styleEffect('استيكر صوت', 'رد على مقطع صوتي أو ريكورد بـ *. ملصق صوت*.'));
            return;
          }
          const audioBuf = await downloadBufferFromContent(quotedAudio, 'audio');
          await sock.sendMessage(remoteJid, { audio: audioBuf, mimetype: quotedAudio.mimetype || 'audio/ogg; codecs=opus', ptt: true });
          await sendBotText(sock, remoteJid, styleEffect('استيكر صوت', '🎙️ تم تجهيز الاستيكر الصوتي بنجاح'));
          return;
        }
        const quotedImage = unwrapAnyMessage(cleanMsg.extendedTextMessage?.contextInfo?.quotedMessage)?.imageMessage;
        const targetImage = cleanMsg.imageMessage || quotedImage;
        if (!targetImage) {
          await sendBotText(sock, remoteJid, styleEffect('ملصق', 'ابعت صورة ومعاها *. ملصق* أو رد على صورة بـ *. ملصق*.'));
          return;
        }
        const buffer = await downloadBufferFromContent(targetImage, 'image');
        await sock.sendMessage(remoteJid, { sticker: buffer });
      } else if (cmd === 'استخراج') {
        const quotedRaw = cleanMsg.extendedTextMessage?.contextInfo?.quotedMessage;
        const extracted = extractMediaForExtraction(quotedRaw) || extractMediaForExtraction(msg.message) || extractMediaForExtraction(cleanMsg);
        if (!extracted) {
          await sendBotText(sock, remoteJid, styleEffect('استخراج الوسائط', 'رد على رسالة فيها صورة أو فيديو بالأمر *. استخراج*.'));
          return;
        }
        const mediaBuf = await downloadBufferFromContent(extracted.content, extracted.kind);
        const botSelfJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null;
        const senderPrivateJid = senderJid && senderJid.endsWith('@s.whatsapp.net') ? senderJid : null;
        const captionText = formatBotReply(
          styleEffect('تم استخراج الوسائط', `👤 المرسل: @${senderJid.split('@')[0]}\n💬 المصدر: ${isGroup ? 'جروب' : 'خاص'}`)
        );
        let delivered = false;
        if (botSelfJid) {
          try {
            await sock.sendMessage(botSelfJid, {
              [extracted.kind]: mediaBuf,
              caption: captionText,
              mentions: [senderJid],
            });
            delivered = true;
          } catch {}
        }
        if (!delivered && senderPrivateJid) {
          await sock.sendMessage(senderPrivateJid, {
            [extracted.kind]: mediaBuf,
            caption: captionText,
            mentions: [senderJid],
          });
        }
        await sendBotText(sock, remoteJid, styleEffect('استخراج آمن', '🔐 تم إرسال المستخرج بنجاح.'));
      } else if (cmd === 'صلاه') {
        if (arg === 'تشغيل' || arg === 'قفل') {
          botData.prayerGroups[remoteJid] = arg === 'تشغيل';
          saveBotData(botData);
          await sendBotText(sock, remoteJid, styleEffect('تذكير الصلاة', arg === 'تشغيل' ? '✅ تم تشغيل تذكير الصلاة.' : '🔕 تم قفل تذكير الصلاة.'));
          return;
        }
        const timings = await getTodayPrayerTimings();
        if (!timings) {
          await sendBotText(sock, remoteJid, styleEffect('مواقيت الصلاة', 'تعذر جلب مواقيت الصلاة الآن.'));
          return;
        }
        await sendBotText(
          sock,
          remoteJid,
          styleEffect(`مواقيت الصلاة • ${botData.settings.prayerCity}`, [
            `🕌 الفجر: ${timings.Fajr}`,
            `🕌 الظهر: ${timings.Dhuhr}`,
            `🕌 العصر: ${timings.Asr}`,
            `🕌 المغرب: ${timings.Maghrib}`,
            `🕌 العشاء: ${timings.Isha}`,
          ].join('\n'))
        );
      } else if (cmd === 'اذكار') {
        if (arg !== 'تشغيل' && arg !== 'قفل') {
          await sendBotText(sock, remoteJid, styleEffect('الأذكار', 'اكتب *. اذكار تشغيل* أو *. اذكار قفل*.'));
          return;
        }
        botData.dhikrGroups[remoteJid] = arg === 'تشغيل';
        saveBotData(botData);
        await sendBotText(sock, remoteJid, styleEffect('الأذكار والأدعية', arg === 'تشغيل' ? '🤍 تم تشغيل الأذكار والأدعية.' : '🔕 تم قفل الأذكار والأدعية.'));
      } else if (cmd === 'حمايه') {
        if (arg !== 'تشغيل' && arg !== 'قفل') {
          await sendBotText(sock, remoteJid, styleEffect('الحماية', 'اكتب *. حماية تشغيل* أو *. حماية قفل*.'));
          return;
        }
        botData.antiBadWords[remoteJid] = arg === 'تشغيل';
        saveBotData(botData);
        await sendBotText(sock, remoteJid, styleEffect('حماية الشتايم', arg === 'تشغيل' ? '🛡️ تم تشغيل حماية الشتايم.' : '⚪ تم قفل حماية الشتايم.'));
      } else if (cmd === 'تصفير') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) {
          await sendBotText(sock, remoteJid, styleEffect('صلاحيات', 'الأمر ده للمشرفين بس.'));
          return;
        }
        const mentioned = getTargetUserJid(msg);
        if (!mentioned) {
          await sendBotText(sock, remoteJid, styleEffect('تصفير التحذيرات', 'منشن الشخص المطلوب.'));
          return;
        }
        if (botData.warnings[remoteJid]) botData.warnings[remoteJid][mentioned] = 0;
        saveBotData(botData);
        await sendBotText(sock, remoteJid, styleEffect('تصفير التحذيرات', `✅ تم تصفير تحذيرات @${mentioned.split('@')[0]}.`), { mentions: [mentioned] });
      } else if (cmd === 'تحذيرات') {
        const target = getTargetUserJid(msg) || senderJid;
        const count = botData.warnings?.[remoteJid]?.[target] || 0;
        await sendBotText(sock, remoteJid, styleEffect('سجل التحذيرات', `⚠️ عدد تحذيرات @${target.split('@')[0]}: *${count}/3*.`), { mentions: [target] });
      } else if (cmd === 'طرد') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) {
          await sendBotText(sock, remoteJid, styleEffect('صلاحيات', 'الأمر ده للمشرفين بس.'));
          return;
        }
        const target = getTargetUserJid(msg);
        if (!target) return;
        await sock.groupParticipantsUpdate(remoteJid, [target], 'remove');
        await sendBotText(sock, remoteJid, styleEffect('طرد عضو', `👋 تم طرد @${target.split('@')[0]}.`), { mentions: [target] });
      } else if (cmd === 'ترقيه') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        const target = getTargetUserJid(msg);
        if (!target) return;
        await sock.groupParticipantsUpdate(remoteJid, [target], 'promote');
        await sendBotText(sock, remoteJid, styleEffect('ترقية مشرف', `👑 تم ترقية @${target.split('@')[0]}.`), { mentions: [target] });
      } else if (cmd === 'تخفيض') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        const target = getTargetUserJid(msg);
        if (!target) return;
        await sock.groupParticipantsUpdate(remoteJid, [target], 'demote');
        await sendBotText(sock, remoteJid, styleEffect('تخفيض إشراف', `⬇️ تم تخفيض @${target.split('@')[0]}.`), { mentions: [target] });
      } else if (cmd === 'منشن') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        const meta = await sock.groupMetadata(remoteJid);
        const members = meta.participants.map((p) => p.id);
        const extraNote = restText ? `\n${restText}` : '';
        await sendBotText(sock, remoteJid, styleEffect('منشن جماعي', `📢${extraNote}\n${members.map((id) => `• @${id.split('@')[0]}`).join('\n')}`), { mentions: members });
      } else if (cmd === 'قفل') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        await sock.groupSettingUpdate(remoteJid, 'announcement');
        await sendBotText(sock, remoteJid, styleEffect('حالة الجروب', botData.editableCommands.قفل?.response || '🔒 تم قفل الجروب.'));
      } else if (cmd === 'فتح') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        await sock.groupSettingUpdate(remoteJid, 'not_announcement');
        await sendBotText(sock, remoteJid, styleEffect('حالة الجروب', botData.editableCommands.فتح?.response || '🔓 تم فتح الجروب.'));
      } else if (cmd === 'رابط') {
        if (!(await isGroupAdmin(sock, remoteJid, senderJid))) return;
        const code = await sock.groupInviteCode(remoteJid);
        await sendBotText(sock, remoteJid, styleEffect('رابط الجروب', `🔗 https://chat.whatsapp.com/${code}`));
      } else if (cmd === 'الجروب') {
        const meta = await sock.groupMetadata(remoteJid);
        await sendBotText(sock, remoteJid, styleEffect('معلومات الجروب', `📌 الاسم: ${meta.subject}\n👥 الأعضاء: ${meta.participants.length}`));
      } else if (cmd === 'وقت') {
        const nowStr = new Date().toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' });
        await sendBotText(sock, remoteJid, styleEffect('الوقت والتاريخ', `🕒 *${nowStr}*`));
      } else if (cmd === 'احسب') {
        const val = safeEvalMath(restText);
        if (val === null) return;
        await sendBotText(sock, remoteJid, styleEffect('آلة حاسبة', `🧮 الناتج: *${val}*`));
      } else if (cmd === 'قرعه' || cmd === 'قرعة') {
        const options = restText.split(/[\/،,|]+/).map((s) => s.trim()).filter(Boolean);
        if (options.length < 2) return;
        await sendBotText(sock, remoteJid, styleEffect('قرعة', `🎲 الاختيار: *${options[Math.floor(Math.random() * options.length)]}*`));
      } else if (cmd === 'اقتباس') {
        await sendBotText(sock, remoteJid, styleEffect('اقتباس', QUOTES_LIST[Math.floor(Math.random() * QUOTES_LIST.length)]));
      } else if (cmd === 'حجر') {
        const choices = ['حجره', 'ورقه', 'مقص'];
        const userChoice = normalizeArabic(arg);
        if (!choices.includes(userChoice)) return;
        const botChoice = choices[Math.floor(Math.random() * choices.length)];
        await sendBotText(sock, remoteJid, styleEffect('حجرة ورقة مقص', `أنت: ${userChoice}\nالبوت: ${botChoice}`));
      } else if (cmd === 'نرد') {
        await sendBotText(sock, remoteJid, styleEffect('زهر النرد', `🎲 الرقم: *${Math.floor(Math.random() * 6) + 1}*`));
      } else if (cmd === 'عمله' || cmd === 'عملة') {
        await sendBotText(sock, remoteJid, styleEffect('رمي العملة', `🪙 النتيجة: *${Math.random() < 0.5 ? 'ملك 👑' : 'كتابة ✍️'}*`));
      } else if (cmd === 'فزوره' || cmd === 'فزورة') {
        const r = RIDDLES_LIST[Math.floor(Math.random() * RIDDLES_LIST.length)];
        lastRiddleByChat.set(remoteJid, r);
        await sendBotText(sock, remoteJid, styleEffect('فزورة', `${r.q}\nاكتب *. اجابة* للحل.`));
      } else if (cmd === 'اجابه' || cmd === 'إجابة' || cmd === 'اجابة') {
        const lastR = lastRiddleByChat.get(remoteJid);
        if (!lastR) return;
        lastRiddleByChat.delete(remoteJid);
        await sendBotText(sock, remoteJid, styleEffect('إجابة الفزورة', `💡 الحل: *${lastR.a}*`));
      } else if (cmd === 'تحدي') {
        const ch = CHALLENGES_LIST[Math.floor(Math.random() * CHALLENGES_LIST.length)];
        const meta = await sock.groupMetadata(remoteJid);
        const candidates = meta.participants.map((p) => p.id).filter(Boolean);
        const chosen = candidates[Math.floor(Math.random() * candidates.length)] || senderJid;
        await sendBotText(sock, remoteJid, styleEffect('تحدي الجروب', `🔥 التحدي لـ @${chosen.split('@')[0]}:\n${ch}`), { mentions: [chosen] });
      } else if (cmd === 'نسبه' || cmd === 'نسبة') {
        const pct = Math.floor(Math.random() * 101);
        await sendBotText(sock, remoteJid, styleEffect('مقياس النسبة', `📊 النسبة: *${pct}%*`));
      } else if (botData.customCommands[cmd]) {
        await sendBotText(sock, remoteJid, styleEffect(cmd, botData.customCommands[cmd].reply));
      }
    } catch (err) {
      console.error('[CMD ERROR]', err?.output?.statusCode || err.message);
    }
  });

  return { sock, pairingCode };
}

app.get('/commands.html', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>HANSODER — الأوامر</title>
  <style>
    :root {
      --bg-1: #070b14;
      --bg-2: #10192d;
      --panel: rgba(17, 26, 46, 0.9);
      --panel-2: rgba(10, 16, 29, 0.86);
      --border: rgba(255, 255, 255, 0.12);
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-2: #a855f7;
      --love: #fb7185;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: "Segoe UI", Tahoma, Geneva, Verdana, sans-serif;
    }

    body {
      min-height: 100vh;
      background:
        radial-gradient(circle at 12% 14%, rgba(56, 189, 248, 0.2), transparent 42%),
        radial-gradient(circle at 88% 18%, rgba(168, 85, 247, 0.22), transparent 45%),
        radial-gradient(circle at 50% 92%, rgba(251, 113, 133, 0.16), transparent 45%),
        linear-gradient(135deg, var(--bg-1), var(--bg-2));
      color: var(--text);
      padding: 24px 16px 64px;
      animation: bgShift 12s ease-in-out infinite alternate;
    }

    @keyframes bgShift {
      0% { background-position: 0% 0%, 100% 0%, 50% 100%, 0% 0%; }
      100% { background-position: 12% 10%, 88% 12%, 50% 85%, 0% 0%; }
    }

    @keyframes popIn {
      from { opacity: 0; transform: translateY(14px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    @keyframes shimmerTitle {
      0% { filter: drop-shadow(0 0 8px rgba(56, 189, 248, 0.25)); }
      50% { filter: drop-shadow(0 0 16px rgba(168, 85, 247, 0.45)); }
      100% { filter: drop-shadow(0 0 8px rgba(251, 113, 133, 0.3)); }
    }

    .wrap {
      max-width: 860px;
      margin: 0 auto;
    }

    .user-header {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 20px 24px;
      margin-bottom: 18px;
      backdrop-filter: blur(18px);
      animation: popIn 0.4s ease both;
    }

    .wa-name {
      font-size: 24px;
      font-weight: 800;
      background: linear-gradient(90deg, var(--accent), var(--accent-2), var(--love));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      animation: shimmerTitle 4s ease-in-out infinite;
    }

    .panel-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 22px;
      backdrop-filter: blur(18px);
      animation: popIn 0.5s ease both;
    }

    .tabs {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }

    button {
      padding: 10px 14px;
      border: none;
      border-radius: 12px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--muted);
      transition: transform 0.2s ease, box-shadow 0.22s ease;
    }

    button:hover {
      transform: translateY(-2px);
    }

    button.active {
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      color: #fff;
      border-color: transparent;
      box-shadow: 0 8px 20px rgba(56, 189, 248, 0.25);
    }

    .section-box {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      animation: popIn 0.28s ease both;
    }

    .section-title {
      font-size: 15px;
      font-weight: 800;
      color: var(--accent);
      margin-bottom: 12px;
    }

    .cmd-list {
      list-style: none;
      display: grid;
      gap: 9px;
    }

    .cmd-card {
      background: rgba(18, 27, 47, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 14px;
      color: #e2e8f0;
      line-height: 1.7;
      transition: transform 0.2s ease, border-color 0.2s ease;
    }

    .cmd-card:hover {
      transform: translateX(-4px);
      border-color: rgba(56, 189, 248, 0.38);
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="user-header">
      <div id="waNameDisplay" class="wa-name">مستخدم واتساب</div>
    </div>

    <div class="panel-card">
      <div id="tabsBar" class="tabs"></div>
      <div id="partContent" class="section-box"></div>
    </div>
  </div>

  <script>
    const PARTS = [
      {
        label: 'العامة',
        title: 'الأوامر العامة',
        items: [
          'لو كتبت <strong>. اوامر</strong> هيظهر لك قائمة الفولدرات والأوامر المتاحة.',
          'لو كتبت <strong>. بنج</strong> هيظهر لك حالة البوت وسرعة استجابته.',
          'لو كتبت <strong>. وقت</strong> هيظهر لك الوقت والتاريخ الحالي.',
          'لو كتبت <strong>. احسب [معادلة]</strong> هيظهر لك ناتج العملية الحسابية.',
          'لو كتبت <strong>. قرعة [أ / ب]</strong> هيختار لك عشوائياً من الخيارات.',
          'لو كتبت <strong>. اقتباس</strong> هيظهر لك حكمة أو فرفشة.',
        ],
      },
      {
        label: 'الوسائط',
        title: 'أوامر الوسائط',
        items: [
          'لو بعت صورة أو رديت عليها وكتبت <strong>. ملصق</strong> هيتحول لملصق.',
          'لو رديت على مقطع صوتي أو ريكورد وكتبت <strong>. استيكر صوت</strong> هيتحول لمقطع صوتي جاهز.',
        ],
      },
      {
        label: 'الجروبات',
        title: 'أوامر الجروبات والحماية',
        items: [
          'لو كتبت <strong>. حماية تشغيل</strong> أو <strong>. حماية قفل</strong> هتشغل أو تقفل حماية الكلمات الممنوعة في الجروب.',
          'لو كتبت <strong>. تحذيرات @عضو</strong> هيظهر لك عدد تحذيرات العضو، وبـ <strong>. تصفير @عضو</strong> هيتصفر العداد.',
          'لو كتبت <strong>. طرد @عضو</strong> أو <strong>. ترقية @عضو</strong> أو <strong>. تخفيض @عضو</strong> هينفذ الإجراء في الجروب.',
          'لو كتبت <strong>. منشن [رسالة]</strong> هيعمل منشن لأعضاء الجروب.',
          'لو كتبت <strong>. قفل</strong> أو <strong>. فتح</strong> أو <strong>. رابط</strong> أو <strong>. الجروب</strong> هيتحكم أو يعرض بيانات الجروب.',
        ],
      },
      {
        label: 'الإسلاميات',
        title: 'الصلاة والأذكار',
        items: [
          'لو كتبت <strong>. صلاة</strong> هتظهر لك مواقيت الصلاة اليوم، وبـ <strong>. صلاة تشغيل / . صلاة قفل</strong> هتتحكم في التذكير.',
          'لو كتبت <strong>. اذكار تشغيل</strong> أو <strong>. اذكار قفل</strong> هتشغل أو تقفل الأذكار والأدعية.',
        ],
      },
      {
        label: 'الألعاب',
        title: 'الألعاب والتسلية',
        items: [
          'لو كتبت <strong>. حجر [حجرة/ورقة/مقص]</strong> هتبدأ لعبة حجرة ورقة مقص.',
          'لو كتبت <strong>. نرد</strong> أو <strong>. عملة</strong> هيرمي النرد أو العملة عشوائياً.',
          'لو كتبت <strong>. فزورة</strong> هتظهر لك فزورة، وبعدها <strong>. اجابة</strong> هيظهر لك الحل.',
          'لو كتبت <strong>. تحدي</strong> هيعمل تحدي عشوائي داخل الجروب، وبـ <strong>. نسبة [موضوع]</strong> هيظهر لك نسبة عشوائية.',
        ],
      },
    ];

    const params = new URLSearchParams(window.location.search);
    const phone = (params.get('phone') || '').replace(/\\D/g, '');
    const initialName = (params.get('name') || '').trim();
    const waNameEl = document.getElementById('waNameDisplay');

    function isValidDisplayName(n) {
      return Boolean(n && n !== '~' && n !== 'undefined' && n !== 'null');
    }

    if (isValidDisplayName(initialName)) {
      waNameEl.textContent = initialName;
    } else if (phone) {
      waNameEl.textContent = phone;
      fetch('/api/pair-status/' + encodeURIComponent(phone))
        .then((r) => r.json())
        .then((d) => {
          if (isValidDisplayName(d?.whatsappName)) {
            waNameEl.textContent = d.whatsappName;
          }
        })
        .catch(() => {});
    }

    const tabsBar = document.getElementById('tabsBar');
    const partContent = document.getElementById('partContent');

    function renderPart(index) {
      const part = PARTS[index] || PARTS[0];
      partContent.innerHTML =
        '<div class="section-title">' + part.title + '</div>' +
        '<ul class="cmd-list">' +
        part.items.map((item) => '<li class="cmd-card">✦ ' + item + '</li>').join('') +
        '</ul>';

      document.querySelectorAll('.tab-btn').forEach((btn, idx) => {
        btn.classList.toggle('active', idx === index);
      });
    }

    PARTS.forEach((p, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab-btn ' + (idx === 0 ? 'active' : '');
      btn.textContent = p.label;
      btn.addEventListener('click', () => renderPart(idx));
      tabsBar.appendChild(btn);
    });

    renderPart(0);
  </script>
</body>
</html>`);
});

app.get('/api/pair-status/:phone', (req, res) => {
  const cleanPhone = sanitizePhone(req.params?.phone);
  if (!cleanPhone || cleanPhone.length < 7) {
    return res.status(400).json({ error: 'رقم الهاتف غير صالح.' });
  }

  const sock = activeSockets.get(cleanPhone);
  const isConnected = Boolean(sock?.user?.id) || Boolean(sock?.authState?.creds?.registered);
  const rawName =
    sock?.user?.name ||
    sock?.user?.verifiedName ||
    sock?.authState?.creds?.me?.name ||
    '';
  const whatsappName = rawName && rawName !== '~' ? rawName : '';

  return res.json({
    phone: cleanPhone,
    connected: isConnected,
    whatsappName,
  });
});

app.post('/api/dev/authorize', (req, res) => {
  const providedKey = String(req.headers['x-dev-key'] || '');
  if (!providedKey || providedKey !== DEV_MASTER_KEY) {
    return res.status(403).json({ error: 'كلمة سر المطور غير صحيحة.' });
  }
  botData.devAccess = { granted: true, grantedAt: new Date().toISOString() };
  saveBotData(botData);
  return res.json({ authorized: true, message: 'تم منح الإذن للمطور بنجاح.' });
});

app.get('/api/dev/state', (req, res) => {
  if (!hasDeveloperPermission(req)) {
    return res.status(403).json({ error: 'يجب منح الإذن أولاً للدخول إلى لوحة المطور.' });
  }

  const sessions = [];
  for (const [phone, sock] of activeSockets.entries()) {
    sessions.push({ phone, connected: Boolean(sock?.user?.id) });
  }

  return res.json({
    sessions,
    settings: botData.settings,
    editableCommands: botData.editableCommands,
    customCommands: botData.customCommands,
    badWords: botData.badWords,
  });
});

app.post('/api/dev/update', (req, res) => {
  if (!hasDeveloperPermission(req)) {
    return res.status(403).json({ error: 'غير مسموح بالتعديل بدون إذن المطور.' });
  }

  const { type, payload } = req.body || {};

  if (type === 'settings' && payload) {
    botData.settings = {
      ...botData.settings,
      developerName: payload.developerName || botData.settings.developerName,
      developerPhone: payload.developerPhone || botData.settings.developerPhone,
      developerChatLink: payload.developerChatLink || botData.settings.developerChatLink,
      prayerCity: payload.prayerCity || botData.settings.prayerCity,
      prayerCountry: payload.prayerCountry || botData.settings.prayerCountry,
      muteDurationMs: Number(payload.muteDurationMs) > 0 ? Number(payload.muteDurationMs) : botData.settings.muteDurationMs,
    };
    cachedPrayerDate = '';
    saveBotData(botData);
    return res.json({ success: true });
  }

  if (type === 'editCommand' && payload?.key) {
    const item = botData.editableCommands[payload.key];
    if (!item) return res.status(404).json({ error: 'الأمر غير موجود.' });
    item.description = String(payload.value || '').trim();
    if (item.response !== null) item.response = String(payload.value || '').trim();
    saveBotData(botData);
    return res.json({ success: true });
  }

  if (type === 'addCustomCommand' && payload?.name && payload?.reply) {
    const cleanName = normalizeArabic(payload.name);
    const folder = ['عامة', 'وسائط', 'جروبات', 'اسلاميات', 'العاب'].includes(payload.folder) ? payload.folder : 'عامة';
    botData.customCommands[cleanName] = {
      folder,
      description: String(payload.reply).trim(),
      reply: String(payload.reply).trim(),
    };
    saveBotData(botData);
    return res.json({ success: true });
  }

  if (type === 'deleteCustomCommand' && payload?.name) {
    const cleanName = normalizeArabic(payload.name);
    delete botData.customCommands[cleanName];
    saveBotData(botData);
    return res.json({ success: true });
  }

  if (type === 'addBadWord' && payload?.word) {
    const word = String(payload.word).trim();
    if (word && !botData.badWords.includes(word)) {
      botData.badWords.push(word);
      saveBotData(botData);
    }
    return res.json({ success: true });
  }

  if (type === 'removeBadWord' && payload?.word) {
    botData.badWords = (botData.badWords || []).filter((w) => w !== payload.word);
    saveBotData(botData);
    return res.json({ success: true });
  }

  return res.status(400).json({ error: 'نوع التعديل غير معروف.' });
});

app.get('/api/sessions', (req, res) => {
  if (!hasDeveloperPermission(req)) {
    return res.status(403).json({ error: 'غير مسموح بعرض الأجهزة المربوطة إلا للمطور بعد الإذن.' });
  }
  const sessions = [];
  for (const [phone, sock] of activeSockets.entries()) {
    sessions.push({ phone, connected: Boolean(sock?.user?.id) });
  }
  return res.json({ sessions });
});

app.delete('/api/sessions/:phone', async (req, res) => {
  try {
    const cleanPhone = sanitizePhone(req.params?.phone);
    if (!cleanPhone || cleanPhone.length < 7) {
      return res.status(400).json({ error: 'رقم الهاتف غير صالح.' });
    }

    const existingSock = activeSockets.get(cleanPhone);
    if (existingSock) {
      try { existingSock.end(new Error('Disconnected by user')); } catch {}
      activeSockets.delete(cleanPhone);
    }

    const sessionPath = path.join(SESSIONS_DIR, cleanPhone);
    if (fs.existsSync(sessionPath)) fs.rmSync(sessionPath, { recursive: true, force: true });

    return res.json({ success: true, phone: cleanPhone, message: 'تم فصل وحذف الجلسة بنجاح.' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'حدث خطأ أثناء فصل الجلسة.' });
  }
});

app.post('/api/pair', async (req, res) => {
  try {
    const cleanPhone = sanitizePhone(req.body?.phone);
    if (!cleanPhone || cleanPhone.length < 7) {
      return res.status(400).json({ error: 'أدخل رقم الهاتف بالرمز الدولي بشكل صحيح.' });
    }

    const { pairingCode } = await startSession(cleanPhone, true);
    if (!pairingCode) {
      return res.json({ phone: cleanPhone, alreadyRegistered: true, message: 'هذا الرقم مسجل ومرتبط بالفعل على السيرفر.' });
    }

    return res.json({ phone: cleanPhone, pairingCode });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'حدث خطأ أثناء إنشاء كود الربط.' });
  }
});

async function restoreExistingSessions() {
  const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const phone = sanitizePhone(entry.name);
      if (phone) {
        startSession(phone, false).catch((err) => console.error(`Failed restoring session ${phone}:`, err.message));
      }
    }
  }
}

app.listen(PORT, async () => {
  console.log(`Server running on http://localhost:${PORT}`);
  await restoreExistingSessions();
});