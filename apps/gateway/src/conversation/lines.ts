import type { AgentFailureReason, ApprovalAction, SpeakerLanguage } from '@twring/contracts';

/**
 * Twring's own spoken lines in each language a person can speak (ADR-036). English is exactly
 * the lines Twring spoke before languages existed. Lines avoid grammatical gender where the
 * language marks it (Hindi, Russian), because Twring speaks in the agent's voice.
 *
 * Spoken yes/no answers to approvals exist for `en`, `hi` and `es`; every other language asks
 * the person to answer on the phone, and a spoken answer is not taken as a decision. In the
 * PHONE_ONLY_APPROVALS languages not even an English "yes" or "no" counts (ADR-059).
 */
export type LineLanguage = SpeakerLanguage;

export interface Lines {
  /** Acknowledgements, taken in turn. None may be only stop words (an echo would read as "wait"). */
  ack: readonly [string, string, string];
  progress: string;
  /** The caller's words wait until the work in progress ends: they were heard (ADR-028). */
  heardWorking: string;
  stopped: string;
  /**
   * What the call opens with (ADR-077), before anyone spoke. Either name may be missing.
   */
  greeting: (firstName: string | undefined, agentName: string | undefined) => string;
  /** After an answer that broke off: says only that the rest was lost, nothing about the work. */
  replyBroken: string;
  /** After the agent sent no answer at all in time: the caller must not wait in silence. */
  noAnswer: string;
  /** After the agent failed before any words (an error, or its answer never came): same reason. */
  agentFailed: string;
  /** In place of `agentFailed` or `replyBroken` when the reason is known; says no more than that. */
  failed: Readonly<Record<AgentFailureReason, string>>;
  /** After an answer the voice cannot read (ADR-069). Only for a language a switch goes back to. */
  answerOnScreen?: string;
  /** Said once, about a minute before the plan's voice minutes end the call (ADR-057). */
  minuteLeft: string;
  /** Said once in place of the code a reply shows but does not read out (the call screen has it). */
  codeOnScreen: string;
  approvalPrompt: (agentName: string, action: ApprovalAction) => string;
  approvalReask: string;
  approvalTimeout: string;
  approvalDenied: string;
}

/** `name` with the words around it, or nothing at all without one. */
const lead = (before: string, name: string | undefined, after = ''): string =>
  name === undefined ? '' : `${before}${name}${after}`;

type Phrases = Record<ApprovalAction, string>;

const EN_PHRASES: Phrases = {
  edit_files: 'change files',
  delete_files: 'delete files',
  run_command: 'run a command',
  read_files: 'read files',
  fetch_web: 'open a web page',
  other: 'do something that needs your OK',
};

const ES_PHRASES: Phrases = {
  edit_files: 'cambiar archivos',
  delete_files: 'borrar archivos',
  run_command: 'ejecutar un comando',
  read_files: 'leer archivos',
  fetch_web: 'abrir una página web',
  other: 'hacer algo que necesita tu permiso',
};

/** Hindi, oblique form before "की अनुमति चाहिए" ("needs permission to ..."). */
const HI_PHRASES: Phrases = {
  edit_files: 'फ़ाइलें बदलने',
  delete_files: 'फ़ाइलें हटाने',
  run_command: 'एक कमांड चलाने',
  read_files: 'फ़ाइलें पढ़ने',
  fetch_web: 'एक वेब पेज खोलने',
  other: 'कुछ करने',
};

const FR_PHRASES: Phrases = {
  edit_files: 'modifier des fichiers',
  delete_files: 'supprimer des fichiers',
  run_command: 'exécuter une commande',
  read_files: 'lire des fichiers',
  fetch_web: 'ouvrir une page web',
  other: 'faire quelque chose qui demande votre accord',
};

const DE_PHRASES: Phrases = {
  edit_files: 'Dateien ändern',
  delete_files: 'Dateien löschen',
  run_command: 'einen Befehl ausführen',
  read_files: 'Dateien lesen',
  fetch_web: 'eine Webseite öffnen',
  other: 'etwas tun, das Ihre Zustimmung braucht',
};

const RU_PHRASES: Phrases = {
  edit_files: 'изменить файлы',
  delete_files: 'удалить файлы',
  run_command: 'выполнить команду',
  read_files: 'прочитать файлы',
  fetch_web: 'открыть веб-страницу',
  other: 'сделать то, что требует вашего разрешения',
};

const PT_PHRASES: Phrases = {
  edit_files: 'alterar arquivos',
  delete_files: 'apagar arquivos',
  run_command: 'executar um comando',
  read_files: 'ler arquivos',
  fetch_web: 'abrir uma página da web',
  other: 'fazer algo que precisa da sua permissão',
};

/** Japanese, before "許可を求めています" ("is asking permission to ..."). */
const JA_PHRASES: Phrases = {
  edit_files: 'ファイルを変更する',
  delete_files: 'ファイルを削除する',
  run_command: 'コマンドを実行する',
  read_files: 'ファイルを読む',
  fetch_web: 'ウェブページを開く',
  other: '確認が必要な操作をする',
};

const IT_PHRASES: Phrases = {
  edit_files: 'modificare dei file',
  delete_files: 'eliminare dei file',
  run_command: 'eseguire un comando',
  read_files: 'leggere dei file',
  fetch_web: 'aprire una pagina web',
  other: 'fare qualcosa che richiede il tuo consenso',
};

const NL_PHRASES: Phrases = {
  edit_files: 'bestanden wijzigen',
  delete_files: 'bestanden verwijderen',
  run_command: 'een opdracht uitvoeren',
  read_files: 'bestanden lezen',
  fetch_web: 'een webpagina openen',
  other: 'iets doen waarvoor je toestemming nodig is',
};

/** Indonesian, after "{agent} ingin" ("{agent} wants to ..."); trial language (ADR-059). */
const ID_PHRASES: Phrases = {
  edit_files: 'mengubah file',
  delete_files: 'menghapus file',
  run_command: 'menjalankan perintah',
  read_files: 'membaca file',
  fetch_web: 'membuka halaman web',
  other: 'melakukan sesuatu yang perlu izin Anda',
};

/** Tamil, before "அனுமதி கேட்கிறது" ("asks permission to ..."); live switch only (ADR-069). */
const TA_PHRASES: Phrases = {
  edit_files: 'கோப்புகளை மாற்ற',
  delete_files: 'கோப்புகளை நீக்க',
  run_command: 'ஒரு கட்டளையை இயக்க',
  read_files: 'கோப்புகளைப் படிக்க',
  fetch_web: 'ஒரு இணையப் பக்கத்தைத் திறக்க',
  other: 'உங்கள் ஒப்புதல் தேவைப்படும் ஒன்றைச் செய்ய',
};

/**
 * Languages whose approvals are answered on the phone only: no spoken answer is a decision, as
 * the hearing tested can lose a "not" (ADR-059).
 */
export const PHONE_ONLY_APPROVALS: ReadonlySet<LineLanguage> = new Set(['id', 'ta']);

export const LINES: Record<LineLanguage, Lines> = {
  en: {
    ack: ['Okay, one moment.', 'Sure, let me see.', 'Right, let me think.'],
    progress: 'Still working on it.',
    heardWorking: 'Got it, still working on it.',
    stopped: 'Okay, stopped.',
    greeting: (name, agent) => `Hey${lead(' ', name)}${lead(", it's ", agent)}. What's up?`,
    replyBroken: 'I lost the rest of that answer.',
    noAnswer: "I didn't get an answer in time. You can ask me again.",
    agentFailed: "Something went wrong and I couldn't answer. You can ask me again.",
    answerOnScreen: "I can't read that answer out loud. It's on your screen.",
    failed: {
      sign_in_expired:
        "Your agent isn't signed in on your computer. Sign in there, then ask me again.",
      usage_limit: 'Your agent has reached its usage limit. Try again later.',
      agent_not_running:
        "Your agent didn't start on your computer. Check it there, then ask me again.",
      computer_offline: "I lost the connection to your computer. Check that it's on and online.",
      provider_error: "Your agent's AI service had a problem. Ask me again in a moment.",
    },
    minuteLeft: 'About one minute left.',
    codeOnScreen: "I've left the code on screen.",
    approvalPrompt: (agent, action) =>
      `${agent} wants to ${EN_PHRASES[action]}. Say yes or no, or tap on your phone.`,
    approvalReask: 'Please say yes or no, or tap on your phone.',
    approvalTimeout: 'No answer, so I said no.',
    approvalDenied: 'Okay, I said no.',
  },
  es: {
    ack: ['De acuerdo, veamos.', 'Claro, déjame ver.', 'Bien, déjame pensar.'],
    progress: 'Sigo trabajando en ello.',
    heardWorking: 'Entendido, sigo trabajando en ello.',
    stopped: 'De acuerdo, me detengo.',
    greeting: (name, agent) => `Hola${lead(' ', name)}${lead(', soy ', agent)}. ¿Qué tal?`,
    replyBroken: 'Lo siento, perdí el resto de esa respuesta.',
    noAnswer: 'Lo siento, la respuesta no llegó a tiempo. Puedes volver a preguntarme.',
    agentFailed: 'Lo siento, algo falló y no pude responder. Puedes volver a preguntarme.',
    failed: {
      sign_in_expired:
        'Tu agente no tiene la sesión iniciada en tu computadora. Inicia sesión allí y vuelve a preguntarme.',
      usage_limit: 'Tu agente llegó a su límite de uso. Inténtalo más tarde.',
      agent_not_running:
        'Tu agente no arrancó en tu computadora. Revísalo allí y vuelve a preguntarme.',
      computer_offline:
        'Perdí la conexión con tu computadora. Comprueba que esté encendida y conectada a internet.',
      provider_error:
        'El servicio de IA de tu agente tuvo un problema. Vuelve a preguntarme en un momento.',
    },
    minuteLeft: 'Queda más o menos un minuto.',
    codeOnScreen: 'He dejado el código en la pantalla.',
    approvalPrompt: (agent, action) =>
      `${agent} quiere ${ES_PHRASES[action]}. Di sí o no, o toca en tu teléfono.`,
    approvalReask: 'Por favor, di sí o no, o toca en tu teléfono.',
    approvalTimeout: 'No hubo respuesta, así que dije que no.',
    approvalDenied: 'De acuerdo, dije que no.',
  },
  hi: {
    ack: ['ठीक है, ज़रा देखते हैं।', 'अच्छा, एक पल दीजिए।', 'जी, सोचने दीजिए।'],
    progress: 'अभी भी इस पर काम चल रहा है।',
    heardWorking: 'ठीक है, सुन लिया। अभी काम चल रहा है।',
    stopped: 'ठीक है, रोक दिया।',
    greeting: (name, agent) =>
      `नमस्ते${lead(' ', name)}${lead(', मैं ', agent, ' हूँ')}। कहिए, क्या बात है?`,
    replyBroken: 'माफ़ कीजिए, उस जवाब का बाकी हिस्सा खो गया।',
    noAnswer: 'माफ़ कीजिए, समय पर जवाब नहीं मिला। आप फिर से पूछ सकते हैं।',
    agentFailed: 'माफ़ कीजिए, कुछ गड़बड़ हो गई और जवाब नहीं मिल पाया। आप फिर से पूछ सकते हैं।',
    failed: {
      sign_in_expired: 'आपके कंप्यूटर पर एजेंट साइन इन नहीं है। वहाँ साइन इन करके मुझसे फिर पूछिए।',
      usage_limit: 'आपके एजेंट की इस्तेमाल की सीमा पूरी हो गई है। थोड़ी देर बाद कोशिश कीजिए।',
      agent_not_running: 'आपके कंप्यूटर पर एजेंट शुरू नहीं हुआ। वहाँ देखकर मुझसे फिर पूछिए।',
      computer_offline:
        'आपके कंप्यूटर से संपर्क टूट गया। देखिए कि वह चालू है और इंटरनेट से जुड़ा है।',
      provider_error: 'आपके एजेंट की एआई सेवा में दिक्कत आई। थोड़ी देर में मुझसे फिर पूछिए।',
    },
    minuteLeft: 'लगभग एक मिनट बाकी है।',
    codeOnScreen: 'कोड स्क्रीन पर छोड़ दिया है।',
    approvalPrompt: (agent, action) =>
      `${agent} को ${HI_PHRASES[action]} की अनुमति चाहिए। हाँ या ना बोलिए, या फ़ोन पर टैप कीजिए।`,
    approvalReask: 'कृपया हाँ या ना बोलिए, या फ़ोन पर टैप कीजिए।',
    approvalTimeout: 'कोई जवाब नहीं आया, इसलिए मैंने मना कर दिया।',
    approvalDenied: 'ठीक है, मैंने मना कर दिया।',
  },
  fr: {
    ack: ["D'accord, voyons.", 'Bien sûr, je regarde.', 'Bon, je réfléchis.'],
    progress: 'Je suis encore dessus.',
    heardWorking: 'Bien noté, je suis encore dessus.',
    stopped: "D'accord, j'arrête.",
    greeting: (name, agent) =>
      `Bonjour${lead(' ', name)}${lead(", c'est ", agent)}. Je vous écoute.`,
    replyBroken: "Désolé, j'ai perdu la fin de cette réponse.",
    noAnswer: "Désolé, la réponse n'est pas arrivée à temps. Vous pouvez me redemander.",
    agentFailed:
      "Désolé, un problème est survenu et je n'ai pas pu répondre. Vous pouvez me redemander.",
    failed: {
      sign_in_expired:
        "Votre agent n'est pas connecté à son compte. Connectez-le sur l'ordinateur, puis redemandez-moi.",
      usage_limit: "Votre agent a atteint sa limite d'utilisation. Réessayez plus tard.",
      agent_not_running:
        "Votre agent n'a pas démarré. Vérifiez sur l'ordinateur, puis redemandez-moi.",
      computer_offline:
        "J'ai perdu la connexion avec votre ordinateur. Vérifiez qu'il est allumé et connecté à Internet.",
      provider_error:
        "Le service d'IA de votre agent a eu un problème. Redemandez-moi dans un instant.",
    },
    minuteLeft: 'Il reste environ une minute.',
    codeOnScreen: "J'ai laissé le code à l'écran.",
    approvalPrompt: (agent, action) =>
      `${agent} veut ${FR_PHRASES[action]}. Répondez sur votre téléphone.`,
    approvalReask: 'Merci de répondre sur votre téléphone.',
    approvalTimeout: "Pas de réponse, alors j'ai refusé.",
    approvalDenied: "D'accord, j'ai refusé.",
  },
  de: {
    ack: ['Okay, einen Moment.', 'Klar, ich schaue mal.', 'Gut, ich überlege kurz.'],
    progress: 'Ich arbeite noch daran.',
    heardWorking: 'Verstanden, ich arbeite noch daran.',
    stopped: 'Okay, gestoppt.',
    greeting: (name, agent) => `Hallo${lead(' ', name)}${lead(', hier ist ', agent)}. Was gibt es?`,
    replyBroken: 'Entschuldigung, der Rest dieser Antwort ist verloren gegangen.',
    noAnswer:
      'Entschuldigung, die Antwort kam nicht rechtzeitig. Sie können mich noch einmal fragen.',
    agentFailed: 'Entschuldigung, da ist etwas schiefgegangen. Sie können mich noch einmal fragen.',
    failed: {
      sign_in_expired:
        'Ihr Agent ist nicht angemeldet. Melden Sie ihn am Computer an und fragen Sie mich noch einmal.',
      usage_limit:
        'Ihr Agent hat sein Nutzungslimit erreicht. Versuchen Sie es später noch einmal.',
      agent_not_running:
        'Ihr Agent ist auf Ihrem Computer nicht gestartet. Sehen Sie dort nach und fragen Sie mich dann noch einmal.',
      computer_offline:
        'Ich habe die Verbindung zu Ihrem Computer verloren. Prüfen Sie, ob er an und online ist.',
      provider_error:
        'Der KI-Dienst Ihres Agenten hatte ein Problem. Fragen Sie mich gleich noch einmal.',
    },
    minuteLeft: 'Noch etwa eine Minute.',
    codeOnScreen: 'Den Code habe ich auf dem Bildschirm gelassen.',
    approvalPrompt: (agent, action) =>
      `${agent} möchte ${DE_PHRASES[action]}. Bitte antworten Sie auf Ihrem Telefon.`,
    approvalReask: 'Bitte antworten Sie auf Ihrem Telefon.',
    approvalTimeout: 'Keine Antwort, also habe ich abgelehnt.',
    approvalDenied: 'Okay, ich habe abgelehnt.',
  },
  ru: {
    ack: ['Хорошо, одну секунду.', 'Сейчас посмотрю.', 'Так, дайте подумать.'],
    progress: 'Всё ещё работаю над этим.',
    heardWorking: 'Понятно, всё ещё работаю над этим.',
    stopped: 'Хорошо, останавливаюсь.',
    greeting: (name, agent) =>
      `Здравствуйте${lead(', ', name)}${lead(', это ', agent)}. Слушаю вас.`,
    replyBroken: 'Извините, остаток этого ответа потерялся.',
    noAnswer: 'Извините, ответ не пришёл вовремя. Можете спросить ещё раз.',
    agentFailed: 'Извините, произошла ошибка, и ответить не получилось. Можете спросить ещё раз.',
    failed: {
      sign_in_expired:
        'На вашем компьютере не выполнен вход в аккаунт агента. Войдите там и спросите меня ещё раз.',
      usage_limit: 'Ваш агент исчерпал лимит использования. Попробуйте позже.',
      agent_not_running:
        'Агент не запустился на вашем компьютере. Проверьте его там и спросите меня ещё раз.',
      computer_offline:
        'Связь с вашим компьютером прервалась. Проверьте, что он включён и подключён к интернету.',
      provider_error:
        'В ИИ-сервисе вашего агента произошёл сбой. Спросите меня ещё раз чуть позже.',
    },
    minuteLeft: 'Осталась примерно минута.',
    codeOnScreen: 'Код можно посмотреть на экране.',
    approvalPrompt: (agent, action) =>
      `${agent} хочет ${RU_PHRASES[action]}. Ответьте на телефоне.`,
    approvalReask: 'Пожалуйста, ответьте на телефоне.',
    approvalTimeout: 'Ответа не было, поэтому запрос отклонён.',
    approvalDenied: 'Хорошо, запрос отклонён.',
  },
  pt: {
    ack: ['Certo, um momento.', 'Claro, vou ver.', 'Bom, vou pensar.'],
    progress: 'Ainda estou nisso.',
    heardWorking: 'Entendi, ainda estou nisso.',
    stopped: 'Certo, parei.',
    greeting: (name, agent) => `Oi${lead(', ', name)}${lead(', aqui é ', agent)}. Tudo bem?`,
    replyBroken: 'Desculpe, perdi o resto dessa resposta.',
    noAnswer: 'Desculpe, a resposta não chegou a tempo. Você pode me perguntar de novo.',
    agentFailed:
      'Desculpe, algo deu errado e não consegui responder. Você pode me perguntar de novo.',
    failed: {
      sign_in_expired:
        'Seu agente não está com a conta conectada no seu computador. Entre na conta por lá e me pergunte de novo.',
      usage_limit: 'Seu agente atingiu o limite de uso. Tente mais tarde.',
      agent_not_running:
        'Seu agente não iniciou no seu computador. Verifique por lá e me pergunte de novo.',
      computer_offline:
        'Perdi a conexão com o seu computador. Veja se ele está ligado e com internet.',
      provider_error:
        'O serviço de IA do seu agente teve um problema. Me pergunte de novo daqui a pouco.',
    },
    minuteLeft: 'Falta mais ou menos um minuto.',
    codeOnScreen: 'Deixei o código na tela.',
    approvalPrompt: (agent, action) =>
      `${agent} quer ${PT_PHRASES[action]}. Responda no seu telefone.`,
    approvalReask: 'Por favor, responda no seu telefone.',
    approvalTimeout: 'Sem resposta, então eu recusei.',
    approvalDenied: 'Certo, eu recusei.',
  },
  ja: {
    ack: ['はい、少々お待ちください。', '確認しますね。', 'ちょっと考えますね。'],
    progress: 'まだ作業中です。',
    heardWorking: '承知しました。まだ作業中です。',
    stopped: 'はい、止めました。',
    greeting: (name, agent) =>
      `${lead('', name, 'さん、')}こんにちは。${lead('', agent, 'です。')}ご用件をどうぞ。`,
    replyBroken: 'すみません、その回答の続きが途切れました。',
    noAnswer: 'すみません、時間内に回答が届きませんでした。もう一度聞いてください。',
    agentFailed: 'すみません、問題が起きて回答できませんでした。もう一度聞いてください。',
    failed: {
      sign_in_expired:
        'エージェントがサインインしていません。パソコンでサインインして、もう一度聞いてください。',
      usage_limit: 'エージェントが利用上限に達しました。しばらくしてからもう一度お試しください。',
      agent_not_running:
        'パソコンでエージェントが起動しませんでした。パソコンで確認してから、もう一度聞いてください。',
      computer_offline:
        'パソコンとの接続が切れました。電源が入っていて、インターネットにつながっているか確認してください。',
      provider_error:
        'エージェントのAIサービスで問題が起きました。少ししてからもう一度聞いてください。',
    },
    minuteLeft: '残りあと1分ほどです。',
    codeOnScreen: 'コードは画面に表示しています。',
    approvalPrompt: (agent, action) =>
      `${agent}が${JA_PHRASES[action]}許可を求めています。スマートフォンで答えてください。`,
    approvalReask: 'スマートフォンで答えてください。',
    approvalTimeout: '応答がなかったので、拒否しました。',
    approvalDenied: 'はい、拒否しました。',
  },
  it: {
    ack: ['Va bene, un momento.', 'Certo, vediamo.', 'Bene, ci penso un attimo.'],
    progress: 'Ci sto ancora lavorando.',
    heardWorking: 'Capito, ci sto ancora lavorando.',
    stopped: 'Va bene, mi fermo.',
    greeting: (name, agent) => `Ciao${lead(' ', name)}${lead(', sono ', agent)}. Come va?`,
    replyBroken: 'Scusa, ho perso il resto di quella risposta.',
    noAnswer: 'Scusa, la risposta non è arrivata in tempo. Puoi chiedermelo di nuovo.',
    agentFailed:
      'Scusa, qualcosa è andato storto e non sono riuscito a rispondere. Puoi chiedermelo di nuovo.',
    failed: {
      sign_in_expired:
        "Il tuo agente non ha effettuato l'accesso sul tuo computer. Accedi da lì e poi chiedimelo di nuovo.",
      usage_limit: 'Il tuo agente ha raggiunto il limite di utilizzo. Riprova più tardi.',
      agent_not_running:
        'Il tuo agente non si è avviato sul tuo computer. Controlla lì e poi chiedimelo di nuovo.',
      computer_offline:
        'Ho perso la connessione con il tuo computer. Controlla che sia acceso e connesso a Internet.',
      provider_error:
        'Il servizio di IA del tuo agente ha avuto un problema. Chiedimelo di nuovo tra poco.',
    },
    minuteLeft: 'Manca circa un minuto.',
    codeOnScreen: 'Ho lasciato il codice sullo schermo.',
    approvalPrompt: (agent, action) =>
      `${agent} vuole ${IT_PHRASES[action]}. Rispondi sul telefono.`,
    approvalReask: 'Per favore, rispondi sul telefono.',
    approvalTimeout: 'Nessuna risposta, quindi ho rifiutato.',
    approvalDenied: 'Va bene, ho rifiutato.',
  },
  nl: {
    ack: ['Oké, een momentje.', 'Tuurlijk, ik kijk even.', 'Goed, even denken.'],
    progress: 'Ik ben er nog mee bezig.',
    heardWorking: 'Begrepen, ik ben er nog mee bezig.',
    stopped: 'Oké, gestopt.',
    greeting: (name, agent) => `Hoi${lead(' ', name)}${lead(', met ', agent)}. Zeg het maar.`,
    replyBroken: 'Excuses, de rest van dat antwoord is verloren gegaan.',
    noAnswer: 'Excuses, het antwoord kwam niet op tijd. Je kunt het me opnieuw vragen.',
    agentFailed:
      'Excuses, er ging iets mis en ik kon niet antwoorden. Je kunt het me opnieuw vragen.',
    failed: {
      sign_in_expired:
        'Je agent is niet ingelogd op je computer. Log daar in en vraag het me dan opnieuw.',
      usage_limit: 'Je agent heeft zijn gebruikslimiet bereikt. Probeer het later opnieuw.',
      agent_not_running:
        'Je agent is niet gestart op je computer. Kijk daar even en vraag het me dan opnieuw.',
      computer_offline:
        'Ik ben de verbinding met je computer kwijt. Kijk of hij aanstaat en online is.',
      provider_error: 'De AI-dienst van je agent had een probleem. Vraag het me zo nog eens.',
    },
    minuteLeft: 'Nog ongeveer een minuut.',
    codeOnScreen: 'De code staat op het scherm.',
    approvalPrompt: (agent, action) =>
      `${agent} wil ${NL_PHRASES[action]}. Antwoord op je telefoon.`,
    approvalReask: 'Antwoord alsjeblieft op je telefoon.',
    approvalTimeout: 'Geen antwoord, dus ik heb geweigerd.',
    approvalDenied: 'Oké, ik heb geweigerd.',
  },
  id: {
    ack: ['Baik, sebentar ya.', 'Oke, saya cek dulu.', 'Baik, saya pikirkan dulu.'],
    progress: 'Masih saya kerjakan.',
    heardWorking: 'Baik, masih saya kerjakan.',
    stopped: 'Baik, saya berhenti.',
    greeting: (name, agent) => `Halo${lead(' ', name)}${lead(', ini ', agent)}. Ada apa?`,
    replyBroken: 'Maaf, sisa jawaban tadi terputus.',
    noAnswer: 'Maaf, jawabannya tidak datang tepat waktu. Silakan tanya lagi.',
    agentFailed: 'Maaf, ada masalah dan saya tidak bisa menjawab. Silakan tanya lagi.',
    failed: {
      sign_in_expired:
        'Agen Anda belum masuk ke akunnya di komputer Anda. Masuk dulu di sana, lalu tanya saya lagi.',
      usage_limit: 'Agen Anda sudah mencapai batas pemakaian. Coba lagi nanti.',
      agent_not_running:
        'Agen Anda tidak bisa mulai di komputer Anda. Periksa di sana, lalu tanya saya lagi.',
      computer_offline:
        'Koneksi ke komputer Anda terputus. Pastikan komputernya menyala dan terhubung ke internet.',
      provider_error: 'Layanan AI agen Anda sedang bermasalah. Tanya saya lagi sebentar lagi.',
    },
    minuteLeft: 'Waktu tersisa sekitar satu menit.',
    codeOnScreen: 'Kodenya saya tampilkan di layar.',
    approvalPrompt: (agent, action) =>
      `${agent} ingin ${ID_PHRASES[action]}. Silakan jawab di ponsel Anda.`,
    approvalReask: 'Silakan jawab di ponsel Anda.',
    approvalTimeout: 'Tidak ada jawaban, jadi saya menolaknya.',
    approvalDenied: 'Baik, saya menolaknya.',
  },
  // The owner approved the wording (2026-12-28), except `failed`, which waits for approval.
  ta: {
    ack: [
      'சரி, இதோ பார்க்கிறேன்.',
      'நிச்சயமாக, பார்த்துச் சொல்கிறேன்.',
      'சரி, கொஞ்சம் யோசிக்கிறேன்.',
    ],
    progress: 'இன்னும் அதைச் செய்துகொண்டிருக்கிறேன்.',
    heardWorking: 'சரி, கேட்டுக்கொண்டேன். இன்னும் அதைச் செய்துகொண்டிருக்கிறேன்.',
    stopped: 'சரி, நிறுத்திவிட்டேன்.',
    greeting: (name, agent) =>
      `வணக்கம்${lead(' ', name)}${lead(', நான் ', agent, ' பேசுகிறேன்')}. சொல்லுங்கள்.`,
    replyBroken: 'மன்னிக்கவும், அந்தப் பதிலின் மீதி கிடைக்கவில்லை.',
    noAnswer: 'மன்னிக்கவும், சரியான நேரத்தில் பதில் வரவில்லை. மீண்டும் கேட்கலாம்.',
    agentFailed: 'மன்னிக்கவும், ஏதோ தவறு நடந்ததால் பதில் சொல்ல முடியவில்லை. மீண்டும் கேட்கலாம்.',
    failed: {
      sign_in_expired:
        'உங்கள் கணினியில் ஏஜென்ட் உள்நுழையவில்லை. அங்கே உள்நுழைந்து, மீண்டும் கேளுங்கள்.',
      usage_limit:
        'உங்கள் ஏஜென்ட்டின் பயன்பாட்டு வரம்பு முடிந்துவிட்டது. சிறிது நேரம் கழித்து முயற்சி செய்யுங்கள்.',
      agent_not_running:
        'உங்கள் கணினியில் ஏஜென்ட் தொடங்கவில்லை. அங்கே சரிபார்த்து, மீண்டும் கேளுங்கள்.',
      computer_offline:
        'உங்கள் கணினியுடன் இணைப்பு துண்டிக்கப்பட்டது. அது இயங்குகிறதா, இணையத்தில் உள்ளதா என்று பாருங்கள்.',
      provider_error:
        'ஏஜென்ட்டின் ஏஐ சேவையில் சிக்கல் ஏற்பட்டது. சிறிது நேரம் கழித்து மீண்டும் கேளுங்கள்.',
    },
    minuteLeft: 'இன்னும் சுமார் ஒரு நிமிடம் மட்டுமே உள்ளது.',
    codeOnScreen: 'குறியீட்டைத் திரையில் காட்டியுள்ளேன்.',
    approvalPrompt: (agent, action) =>
      `${agent} ${TA_PHRASES[action]} அனுமதி கேட்கிறது. உங்கள் ஃபோனில் பதில் சொல்லுங்கள்.`,
    approvalReask: 'தயவுசெய்து உங்கள் ஃபோனில் பதில் சொல்லுங்கள்.',
    approvalTimeout: 'பதில் வராததால், வேண்டாம் என்று சொல்லிவிட்டேன்.',
    approvalDenied: 'சரி, வேண்டாம் என்று சொல்லிவிட்டேன்.',
  },
};

/** Spoken approval words beyond English, which every speaker may also use ("yes", "okay"). */
export const SPOKEN_APPROVAL_WORDS: Partial<
  Record<
    LineLanguage,
    {
      yes: readonly string[];
      no: readonly string[];
      /** Polite words allowed around an answer ("sí, por favor"), as English "please" is. */
      fillers: readonly string[];
    }
  >
> = {
  hi: {
    yes: [
      'हाँ',
      'हां',
      'हा',
      'हाँ जी',
      'जी हाँ',
      'जी',
      'ठीक है',
      'कर दो',
      'कर दीजिए',
      'करो',
      'चलो',
      'बिल्कुल',
      'haan',
      'han',
      'haa',
      'ha',
      'theek hai',
      'thik hai',
      'kar do',
      'ji',
      'bilkul',
    ],
    no: [
      'ना',
      'नहीं',
      'नही',
      'मत करो',
      'मत कीजिए',
      'रहने दो',
      'रहने दीजिए',
      'nahi',
      'nahin',
      'na',
      'mat karo',
      'rehne do',
    ],
    fillers: ['प्लीज़', 'प्लीज', 'धन्यवाद', 'शुक्रिया', 'please', 'shukriya', 'dhanyavaad'],
  },
  es: {
    yes: [
      'sí',
      'si',
      'claro',
      'vale',
      'dale',
      'adelante',
      'hazlo',
      'de acuerdo',
      'correcto',
      'bueno',
      'por supuesto',
      'okey',
    ],
    no: ['no', 'nop', 'todavía no', 'ahora no', 'nunca', 'no lo hagas', 'mejor no'],
    fillers: ['por favor', 'gracias', 'muchas gracias', 'oye'],
  },
};

/** Words that only ask Twring to stop talking (ADR-017), beyond English. */
export const STOP_WORDS: Partial<Record<LineLanguage, readonly string[]>> = {
  hi: [
    'रुको',
    'रुकिए',
    'रुको ज़रा',
    'एक मिनट',
    'एक सेकंड',
    'बस',
    'सॉरी',
    'माफ़ कीजिए',
    'ruko',
    'rukiye',
    'ek minute',
    'ek second',
    'bas',
  ],
  es: ['espera', 'espere', 'para', 'alto', 'un momento', 'un segundo', 'perdón', 'disculpa'],
  ta: [
    'நிறுத்து',
    'நிறுத்துங்கள்',
    'நில்லு',
    'நில்லுங்கள்',
    'பொறு',
    'பொறுங்கள்',
    'ஒரு நிமிடம்',
    'ஒரு நிமிஷம்',
    'போதும்',
    'மன்னிக்கவும்',
  ],
};

/**
 * Words that only ask whether anyone is there ("hello?", "can you hear me?"). Said while the agent
 * works they are no request: the agent carries on (ADR-060). English counts in every language.
 */
export const CHECK_IN_WORDS: Partial<Record<LineLanguage, readonly string[]>> = {
  en: [
    'hello',
    'hello there',
    'hi',
    'hi there',
    'hey',
    'hey there',
    'are you there',
    'are you still there',
    'are you here',
    'you there',
    'you still there',
    'still there',
    'anyone there',
    'anybody there',
    'is anyone there',
    'is anybody there',
    'can you hear me',
    'do you hear me',
    'you hear me',
    'are you listening',
  ],
  es: [
    'hola',
    'aló',
    'estás ahí',
    'sigues ahí',
    'está ahí',
    'me escuchas',
    'me oyes',
    'me escucha',
    'puedes oírme',
    'hay alguien',
    'hay alguien ahí',
  ],
  fr: [
    'allô',
    'allo',
    'bonjour',
    'tu es là',
    "t'es là",
    'tu es toujours là',
    'vous êtes là',
    'vous êtes toujours là',
    "tu m'entends",
    "vous m'entendez",
    "est-ce que tu m'entends",
    "est-ce que vous m'entendez",
    "il y a quelqu'un",
  ],
  de: [
    'hallo',
    'bist du da',
    'bist du noch da',
    'sind sie da',
    'sind sie noch da',
    'hörst du mich',
    'hören sie mich',
    'kannst du mich hören',
    'können sie mich hören',
    'ist da jemand',
    'ist jemand da',
  ],
  hi: [
    'हेलो',
    'हैलो',
    'हलो',
    'नमस्ते',
    'आप हैं',
    'आप वहाँ हैं',
    'क्या आप वहाँ हैं',
    'सुन रहे हो',
    'सुन रहे हैं',
    'आप सुन रहे हैं',
    'क्या आप सुन रहे हैं',
    'क्या तुम सुन रहे हो',
    'आवाज़ आ रही है',
    'मेरी आवाज़ आ रही है',
    'क्या मेरी आवाज़ आ रही है',
    'sun rahe ho',
    'aap sun rahe hain',
    'kya aap sun rahe hain',
    'awaaz aa rahi hai',
  ],
  ru: [
    'алло',
    'алё',
    'привет',
    'ты здесь',
    'ты тут',
    'вы здесь',
    'вы тут',
    'ты меня слышишь',
    'вы меня слышите',
    'слышишь меня',
    'слышите меня',
    'меня слышно',
    'есть кто',
  ],
  pt: [
    'alô',
    'olá',
    'oi',
    'você está aí',
    'você tá aí',
    'ainda está aí',
    'está aí',
    'tá aí',
    'está me ouvindo',
    'tá me ouvindo',
    'você está me ouvindo',
    'você me ouve',
    'tem alguém aí',
  ],
  ja: [
    'もしもし',
    'こんにちは',
    'ハロー',
    '聞こえますか',
    '聞こえてますか',
    '聞こえていますか',
    '聞こえる',
    'いますか',
    '誰かいますか',
  ],
  it: [
    'pronto',
    'ciao',
    'ci sei',
    'ci sei ancora',
    'sei lì',
    'sei ancora lì',
    'mi senti',
    'mi sente',
    "c'è qualcuno",
  ],
  nl: [
    'hallo',
    'ben je er',
    'ben je er nog',
    'ben je daar',
    'bent u er',
    'bent u er nog',
    'hoor je me',
    'hoor je mij',
    'hoort u mij',
    'kun je me horen',
    'is daar iemand',
  ],
  id: [
    'halo',
    'hai',
    'kamu di sana',
    'apa kamu di sana',
    'apakah kamu di sana',
    'apakah anda di sana',
    'masih di sana',
    'kamu dengar',
    'bisa dengar saya',
    'apakah kamu bisa mendengar saya',
    'ada orang',
  ],
  ta: [
    'ஹலோ',
    'வணக்கம்',
    'இருக்கீங்களா',
    'இருக்கிறீர்களா',
    'கேட்குதா',
    'கேக்குதா',
    'கேட்கிறதா',
    'நான் பேசுவது கேட்கிறதா',
    'நான் பேசுறது கேக்குதா',
    'யாராவது இருக்கீங்களா',
  ],
};
