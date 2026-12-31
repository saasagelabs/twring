import type { ApprovalFacts, ApprovalWarning } from './approval-describer';
import type { LineLanguage } from './lines';

/** What a permission question adds before its last sentence. Never a yes, a no or a stop word. */
interface FactLines extends Record<ApprovalWarning, string> {
  start: (command: string) => string;
}

const FACT_LINES: Record<LineLanguage, FactLines> = {
  en: {
    start: (command) => `It starts with ${command}.`,
    admin: 'It runs as administrator.',
    download: 'It downloads something and runs it.',
    delete: 'It can delete files.',
    several: 'It is more than one command.',
    cut: 'Part of it is missing on your phone.',
  },
  es: {
    start: (command) => `Empieza con ${command}.`,
    admin: 'Se ejecuta como administrador.',
    download: 'Descarga algo y lo ejecuta.',
    delete: 'Puede borrar archivos.',
    several: 'Es más de un comando.',
    cut: 'En tu teléfono falta una parte.',
  },
  hi: {
    start: (command) => `यह ${command} से शुरू होता है।`,
    admin: 'यह एडमिनिस्ट्रेटर के रूप में चलता है।',
    download: 'यह कुछ डाउनलोड करके उसे चलाता है।',
    delete: 'यह फ़ाइलें मिटा सकता है।',
    several: 'इसमें एक से ज़्यादा कमांड हैं।',
    cut: 'इसका कुछ हिस्सा आपके फ़ोन पर नहीं दिख रहा है।',
  },
  fr: {
    start: (command) => `Elle commence par ${command}.`,
    admin: "Elle s'exécute en tant qu'administrateur.",
    download: "Elle télécharge quelque chose et l'exécute.",
    delete: 'Elle peut supprimer des fichiers.',
    several: 'Il y a plusieurs commandes.',
    cut: 'Une partie manque sur votre téléphone.',
  },
  de: {
    start: (command) => `Er beginnt mit ${command}.`,
    admin: 'Er läuft als Administrator.',
    download: 'Er lädt etwas herunter und führt es aus.',
    delete: 'Er kann Dateien löschen.',
    several: 'Es sind mehrere Befehle.',
    cut: 'Auf Ihrem Telefon fehlt ein Teil davon.',
  },
  ru: {
    start: (command) => `Она начинается с ${command}.`,
    admin: 'Она выполняется от имени администратора.',
    download: 'Она скачивает что-то и запускает это.',
    delete: 'Она может удалить файлы.',
    several: 'Здесь несколько команд.',
    cut: 'На телефоне видна только часть.',
  },
  pt: {
    start: (command) => `Começa com ${command}.`,
    admin: 'É executado como administrador.',
    download: 'Baixa algo e executa.',
    delete: 'Pode apagar arquivos.',
    several: 'É mais de um comando.',
    cut: 'Falta uma parte no seu telefone.',
  },
  ja: {
    start: (command) => `${command}で始まるコマンドです。`,
    admin: '管理者として実行されます。',
    download: '何かをダウンロードして実行します。',
    delete: 'ファイルを削除する可能性があります。',
    several: '複数のコマンドです。',
    cut: 'スマートフォンには一部しか表示されていません。',
  },
  it: {
    start: (command) => `Inizia con ${command}.`,
    admin: 'Viene eseguito come amministratore.',
    download: 'Scarica qualcosa e lo esegue.',
    delete: 'Può eliminare file.',
    several: 'È più di un comando.',
    cut: 'Sul telefono manca una parte.',
  },
  nl: {
    start: (command) => `Het begint met ${command}.`,
    admin: 'Het draait als beheerder.',
    download: 'Het downloadt iets en voert het uit.',
    delete: 'Het kan bestanden verwijderen.',
    several: 'Het is meer dan één opdracht.',
    cut: 'Op je telefoon ontbreekt een deel.',
  },
  id: {
    start: (command) => `Perintah ini dimulai dengan ${command}.`,
    admin: 'Perintah ini berjalan sebagai administrator.',
    download: 'Perintah ini mengunduh sesuatu dan menjalankannya.',
    delete: 'Perintah ini bisa menghapus file.',
    several: 'Ada lebih dari satu perintah.',
    cut: 'Sebagian perintah tidak terlihat di ponsel Anda.',
  },
  ta: {
    start: (command) => `இது ${command} என்று தொடங்குகிறது.`,
    admin: 'இது நிர்வாகியாக இயங்கும்.',
    download: 'இது ஒன்றைப் பதிவிறக்கி இயக்கும்.',
    delete: 'இது கோப்புகளை நீக்கலாம்.',
    several: 'இதில் ஒன்றுக்கு மேற்பட்ட கட்டளைகள் உள்ளன.',
    cut: 'இதன் ஒரு பகுதி உங்கள் ஃபோனில் தெரியவில்லை.',
  },
};

/** The sentences for `facts`, in the order they are spoken. */
export function approvalFactSentences(facts: ApprovalFacts, language: LineLanguage): string[] {
  const lines = FACT_LINES[language];
  return [
    ...(facts.start === undefined ? [] : [lines.start(facts.start)]),
    ...facts.warnings.map((warning) => lines[warning]),
  ];
}
