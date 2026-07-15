// Compact - manually compresses long SillyTavern chat contexts with the active chat-completion model.

import {
    eventSource,
    event_types,
    extension_prompt_roles,
    extension_prompt_types,
    Generate,
    generateRaw,
    main_api,
    saveChatConditional,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { hideChatMessageRange } from '../../../chats.js';
import { getTokenCountAsync } from '../../../tokenizers.js';
import { removeReasoningFromString } from '../../../reasoning.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE } from '../../../slash-commands/SlashCommandArgument.js';

const EXTENSION_ID = 'SillyTavern-Compact';
const SETTINGS_KEY = 'compact';
const SUMMARY_PROMPT_KEY = 'compact_summary';
const WARNING_ROUND_STEP = 10;

const SUMMARY_PROMPT = `IMPORTANT: Stop roleplaying now. You are not a character in the conversation.

Summarize all prior conversation content that appears before this instruction so the roleplay can continue later with minimal context loss.

Requirements:
- Output only the summary. No preface, no headings, no analysis.
- Use the same primary language as the conversation.
- Preserve character names, relationships, goals, promises, secrets, conflicts, locations, important objects, world rules, character state, unresolved plot threads, and any details needed for continuity.
- Merge old summaries and dialogue into one coherent memory if a previous summary is present.
- Omit filler, repeated phrasing, and line-by-line narration unless it changes continuity.
- Do not continue the scene. Do not answer as any character.`;

const defaultSettings = {
    triggerTokens: 120000,
    keepRounds: 20,
};

const settings = { ...defaultSettings };
let isCompacting = false;

function toast(kind, message) {
    if (typeof toastr !== 'undefined') {
        toastr[kind](message, 'Compact');
    }
}

function loadSettings() {
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = {};
    }

    for (const key of Object.keys(defaultSettings)) {
        if (extension_settings[SETTINGS_KEY][key] === undefined) {
            extension_settings[SETTINGS_KEY][key] = defaultSettings[key];
        }
    }

    settings.triggerTokens = readPositiveNumber(extension_settings[SETTINGS_KEY].triggerTokens, defaultSettings.triggerTokens);
    settings.keepRounds = readPositiveNumber(extension_settings[SETTINGS_KEY].keepRounds, defaultSettings.keepRounds);

    extension_settings[SETTINGS_KEY].triggerTokens = settings.triggerTokens;
    extension_settings[SETTINGS_KEY].keepRounds = settings.keepRounds;
}

function saveSettings() {
    extension_settings[SETTINGS_KEY].triggerTokens = settings.triggerTokens;
    extension_settings[SETTINGS_KEY].keepRounds = settings.keepRounds;
    saveSettingsDebounced();
}

function readPositiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function applySettingsToUi() {
    $('#cc_trigger_tokens').val(settings.triggerTokens);
    $('#cc_keep_rounds').val(settings.keepRounds);
}

function bindNumberInput(selector, settingsKey, minimum, onAfterSave = () => {}) {
    $(selector).on('input change', function () {
        const next = Math.max(minimum, readPositiveNumber($(this).val(), defaultSettings[settingsKey]));
        settings[settingsKey] = next;
        $(this).val(next);
        saveSettings();
        onAfterSave();
    });
}

function setupListeners() {
    bindNumberInput('#cc_trigger_tokens', 'triggerTokens', 1000, updateStats);
    bindNumberInput('#cc_keep_rounds', 'keepRounds', 0, updateStats);
}

function getMetadata() {
    const ctx = getContext();
    if (!ctx.chatMetadata) ctx.chatMetadata = {};
    if (!ctx.chatMetadata[SETTINGS_KEY] || typeof ctx.chatMetadata[SETTINGS_KEY] !== 'object') {
        ctx.chatMetadata[SETTINGS_KEY] = {};
    }
    return ctx.chatMetadata[SETTINGS_KEY];
}

function readSummaryFromMetadata() {
    return String(getMetadata().summary || '');
}

function injectSummary(summary = readSummaryFromMetadata()) {
    const chat = getContext().chat;
    const visibleMessages = Array.isArray(chat)
        ? chat.filter(message => !message.is_system && message.mes).length
        : 0;

    setExtensionPrompt(
        SUMMARY_PROMPT_KEY,
        summary || '',
        extension_prompt_types.IN_CHAT,
        visibleMessages + 1,
        false,
        extension_prompt_roles.SYSTEM,
    );
}

function getKeepMessageCount() {
    return Math.max(0, settings.keepRounds * 2);
}

function getCompressRange(chat) {
    const keepMessages = getKeepMessageCount();
    const hideEnd = chat.length - keepMessages - 1;
    if (hideEnd < 0) return null;
    return { hideStart: 0, hideEnd };
}

async function captureDryRunPrompt() {
    return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            eventSource.removeListener(event_types.GENERATE_AFTER_DATA, onData);
            reject(new Error('Timed out while building compact prompt'));
        }, 30000);

        const onData = (generateData, dryRun) => {
            if (!dryRun || main_api !== 'openai') return;
            clearTimeout(timeout);
            eventSource.removeListener(event_types.GENERATE_AFTER_DATA, onData);
            resolve(Array.isArray(generateData?.prompt) ? structuredClone(generateData.prompt) : null);
        };

        eventSource.on(event_types.GENERATE_AFTER_DATA, onData);

        Generate('normal', {}, true).catch((error) => {
            clearTimeout(timeout);
            eventSource.removeListener(event_types.GENERATE_AFTER_DATA, onData);
            reject(error);
        });
    });
}

async function buildCompactPrompt(chat, range) {
    injectSummary();

    const keepStart = range.hideEnd + 1;
    const originalHiddenStates = new Map();

    try {
        for (let i = keepStart; i < chat.length; i++) {
            originalHiddenStates.set(i, !!chat[i].is_system);
            chat[i].is_system = true;
        }

        const compactPrompt = await captureDryRunPrompt();
        if (!Array.isArray(compactPrompt) || compactPrompt.length === 0) {
            throw new Error('Could not build a chat-completion prompt for compaction');
        }

        compactPrompt.push({ role: 'system', content: SUMMARY_PROMPT });
        return compactPrompt;
    } finally {
        for (const [index, wasHidden] of originalHiddenStates) {
            if (chat[index]) {
                chat[index].is_system = wasHidden;
            }
        }
    }
}

async function compactNow() {
    if (isCompacting) {
        toast('warning', 'Compaction is already running.');
        return '';
    }

    if (main_api !== 'openai') {
        toast('warning', 'Compact only works with chat completion API.');
        return '';
    }

    const ctx = getContext();
    const chat = ctx.chat;
    if (!Array.isArray(chat) || chat.length === 0) {
        toast('warning', 'Not enough messages to compact.');
        return '';
    }

    const range = getCompressRange(chat);
    if (!range) {
        toast('warning', 'Not enough messages to compact.');
        return '';
    }

    const beforeChatId = ctx.chatId;
    isCompacting = true;
    toast('info', 'Compacting context...');

    try {
        const prompt = await buildCompactPrompt(chat, range);
        const raw = await generateRaw({
            prompt,
            api: 'openai',
            trimNames: false,
        });
        const summary = removeReasoningFromString(raw).trim();
        if (!summary) {
            throw new Error('Compaction returned an empty summary');
        }

        if (getContext().chatId !== beforeChatId) {
            toast('warning', 'Chat changed before compaction finished. Result discarded.');
            return '';
        }

        await persistSummary(summary, range);
        toast('success', 'Context compacted.');
        updateStats();
    } catch (error) {
        console.error('[Compact] Compaction failed', error);
        toast('error', `Compaction failed: ${error.message || error}`);
    } finally {
        isCompacting = false;
    }

    return '';
}

async function persistSummary(summary, range) {
    if (range.hideStart <= range.hideEnd) {
        await hideChatMessageRange(range.hideStart, range.hideEnd, false);
    }

    const meta = getMetadata();
    meta.summary = summary;
    meta.hideUpTo = range.hideEnd;
    meta.lastCompressedAt = Date.now();
    meta.compressionCount = (Number(meta.compressionCount) || 0) + 1;
    meta.lastWarningBucket = null;

    try {
        meta.summaryTokens = await getTokenCountAsync(summary);
    } catch (error) {
        console.warn('[Compact] Could not count summary tokens', error);
        meta.summaryTokens = 0;
    }

    injectSummary(summary);
    await saveChatConditional();
}

async function getVisibleChatTokenCount(chat) {
    const text = chat
        .filter(message => !message.is_system && message.mes)
        .map(message => `${message.name || ''}: ${message.mes}`)
        .join('\n\n');

    if (!text.trim()) return 0;
    return await getTokenCountAsync(text);
}

async function maybeWarnOverThreshold(coreChat) {
    if (main_api !== 'openai') return;

    let tokenCount = 0;
    try {
        tokenCount = await getVisibleChatTokenCount(coreChat);
    } catch (error) {
        console.warn('[Compact] Could not count context tokens for threshold reminder', error);
        return;
    }

    const meta = getMetadata();
    if (tokenCount < settings.triggerTokens) {
        meta.lastWarningBucket = null;
        return;
    }

    const visibleMessages = coreChat.filter(message => !message.is_system && message.mes).length;
    const visibleRounds = Math.floor(visibleMessages / 2);
    const bucket = Math.floor(visibleRounds / WARNING_ROUND_STEP);

    if (meta.lastWarningBucket === bucket) return;

    meta.lastWarningBucket = bucket;
    toast('warning', `Context is about ${tokenCount} tokens. Use /compact to compress it.`);
    await saveChatConditional();
}

async function ccInterInjectSummary(chat, _contextSize, _abort, type) {
    try {
        if (main_api !== 'openai') return;
        injectSummary();
        if (type === 'quiet' || type === 'swipe') return;
        await maybeWarnOverThreshold(chat);
    } catch (error) {
        console.error('[Compact] Interceptor failed', error);
    }
}
globalThis.ccInterInjectSummary = ccInterInjectSummary;

function onChatChanged() {
    injectSummary();
    updateStats();
}

async function updateStats() {
    const el = $('#cc_stats');
    if (!el?.length) return;

    const meta = getMetadata();
    const chat = getContext().chat;
    let totalTokens = 0;

    if (Array.isArray(chat) && chat.length) {
        try {
            totalTokens = await getVisibleChatTokenCount(chat);
        } catch {
            totalTokens = 0;
        }
    }

    const summary = readSummaryFromMetadata();
    el.text([
        `Current visible chat tokens: ${totalTokens}`,
        `Hidden up to message: ${Number.isFinite(Number(meta.hideUpTo)) ? meta.hideUpTo : '(none)'}`,
        `Summary: ${summary ? `${meta.summaryTokens || 0} tokens, ${summary.length} chars` : '(none)'}`,
        `Compression count: ${meta.compressionCount || 0}`,
    ].join('\n'));
}

export async function init() {
    loadSettings();

    const html = await renderExtensionTemplateAsync(`third-party/${EXTENSION_ID}`, 'settings', {});
    $('#extensions_settings').append(html);

    setupListeners();
    applySettingsToUi();

    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.CHAT_LOADED, onChatChanged);
    for (const eventType of [
        event_types.MESSAGE_DELETED,
        event_types.MESSAGE_UPDATED,
        event_types.MESSAGE_SWIPED,
    ]) {
        eventSource.on(eventType, onChatChanged);
    }

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'compact',
        callback: compactNow,
        helpString: 'Compress the current chat context with the active chat-completion model.',
        returns: ARGUMENT_TYPE.STRING,
    }));

    onChatChanged();
    console.log('[Compact] Loaded.');
}
