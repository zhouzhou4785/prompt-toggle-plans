import { promptManager } from '../../../openai.js';
import { getContext as context } from '../../../st-context.js';

const FIELD = 'st_prompt_toggle_plans_v1';

function toggleEntries() {
    const rows = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);
    return rows.filter(row => {
        const prompt = promptManager.getPromptById(row.identifier);
        return prompt && promptManager.isPromptToggleAllowed(prompt);
    });
}

function makeName(plans, note) {
    const { groupId, characterId, characters } = context();
    const cardName = groupId ? null : characters[characterId]?.name;
    const base = [cardName?.trim() || '方案', note.trim()].filter(Boolean).join(' · ');
    const names = new Set(plans.map(plan => plan.name));
    let name = base;
    for (let n = 2; names.has(name); n++) name = base + '（' + n + '）';
    return name;
}

function readPlans(manager, name) {
    const plans = manager.readPresetExtensionField({ name, path: FIELD }) ?? [];
    if (!Array.isArray(plans) || !plans.every(plan =>
        typeof plan?.name === 'string' && plan.name && plan.states &&
        typeof plan.states === 'object' && !Array.isArray(plan.states) &&
        Object.values(plan.states).every(value => typeof value === 'boolean')
    )) throw new Error('此预设中的方案数据无法读取。');
    return plans;
}

async function writePlans(manager, name, plans) {
    // The native helper updates the live settings and the saved preset in memory
    // before the server acknowledges the write. Restore those fields on failure.
    const preset = manager.getCompletionPresetByName(name);
    if (!preset) throw new Error('请先保存当前预设。');
    const { settings } = manager.getPresetList();
    const previous = [settings, preset].filter(Boolean).map(owner => ({
        owner, value: owner.extensions?.[FIELD],
    }));
    try {
        await manager.writePresetExtensionField({ name, path: FIELD, value: plans });
    } catch (error) {
        for (const { owner, value } of previous) {
            if (owner.extensions?.[FIELD] !== plans) continue;
            if (value === undefined) delete owner.extensions[FIELD];
            else owner.extensions[FIELD] = value;
        }
        context().saveSettingsDebounced();
        throw error;
    }
}

async function applyPlan(plan) {
    const rows = toggleEntries();
    const matches = rows.filter(row => Object.hasOwn(plan.states, row.identifier));
    if (!matches.length) throw new Error('当前条目与此方案没有匹配项。');
    const changes = matches.filter(row => Boolean(row.enabled) !== plan.states[row.identifier]);
    if (changes.length) {
        const counts = promptManager.tokenHandler.getCounts();
        for (const row of changes) {
            row.enabled = plan.states[row.identifier];
            counts[row.identifier] = null;
        }
        context().saveSettingsDebounced();
        await promptManager.render();
    }
    const skipped = Object.keys(plan.states).length - matches.length;
    const result = changes.length ? '已更改 ' + changes.length + ' 项' : '开关已与方案一致';
    return result + (skipped > 0 ? '，已跳过 ' + skipped + ' 个失效条目' : '') + '。';
}

function mount() {
    const anchor = document.getElementById('completion_prompt_manager');
    if (!anchor || document.getElementById('st-prompt-toggle-plans')) return;
    const panel = document.createElement('section');
    panel.id = 'st-prompt-toggle-plans';
    panel.setAttribute('aria-label', '方案');
    panel.innerHTML = `
        <div class="st-plan-row">
            <strong>方案</strong>
            <input class="text_pole" aria-label="方案备注（可选）" placeholder="备注">
            <button type="button" class="menu_button" data-action="save" aria-label="保存" title="保存">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M4 3h13l4 4v14H3V4z M7 3v6h9V3 M7 21v-8h10v8"/>
                </svg>
            </button>
        </div>
        <div class="st-plan-row">
            <span class="st-plan-picker"><select aria-label="已保存的方案"></select></span>
            <button type="button" class="menu_button" data-action="apply" aria-label="应用" title="应用">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m4 12 5 5 11-11"/></svg>
            </button>
            <button type="button" class="menu_button" data-action="remove" aria-label="删除" title="删除">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                    <path d="M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7"/>
                </svg>
            </button>
        </div>
        <small class="st-plan-help"></small>
        <small role="status" aria-live="polite"></small>`;
    // The host places the prompt list inside a horizontal range-control row.
    const listBlock = anchor.parentElement.matches('.range-block') ? anchor.parentElement : anchor;
    listBlock.before(panel);

    const select = panel.querySelector('select');
    const note = panel.querySelector('input');
    const status = panel.querySelector('[role=status]');
    const help = panel.querySelector('.st-plan-help');
    let feedbackTimer;
    let shownPreset;
    let switching = false;
    let busy = false;
    const getManager = () => context().getPresetManager('openai');

    function refresh(preferredName) {
        let plans = [];
        let ready = false;
        let hint = switching ? '正在读取预设…' : '请先在 AI 回复配置中选择聊天补全预设。';
        const manager = getManager();
        const name = manager?.getSelectedPresetName();
        const samePreset = shownPreset === name;
        const keep = preferredName ?? (samePreset ? select.value : '');
        if (!samePreset) {
            shownPreset = name;
            note.value = '';
            status.textContent = '';
        }
        try {
            if (name && !switching && promptManager) {
                if (!manager.readPresetExtensionField || !manager.writePresetExtensionField) {
                    throw new Error('当前酒馆缺少预设扩展字段接口，请升级后使用。');
                }
                plans = readPlans(manager, name);
                ready = true;
                hint = '';
            }
        } catch (error) {
            hint = error.message;
        }
        help.textContent = hint;
        select.replaceChildren(...plans.map(plan => new Option(plan.name, plan.name)));
        if (!plans.length) select.add(new Option('暂无方案', ''));
        if (plans.some(plan => plan.name === keep)) select.value = keep;
        select.disabled = busy || !plans.length;
        note.disabled = busy || !ready;
        for (const button of panel.querySelectorAll('button')) {
            button.disabled = busy || !ready || (button.dataset.action !== 'save' && !plans.length);
        }
    }

    panel.addEventListener('click', async event => {
        const action = event.target.closest('button')?.dataset.action;
        if (!action || busy || switching) return;
        const manager = getManager();
        const name = manager?.getSelectedPresetName();
        if (!name || name !== shownPreset) return refresh();
        const choice = select.value;
        let preferred;
        clearTimeout(feedbackTimer);
        status.textContent = '';
        busy = true;
        refresh(choice);
        try {
            const plans = readPlans(manager, name);
            const plan = plans.find(item => item.name === choice);
            let message;
            if (action === 'save') {
                const rows = toggleEntries();
                if (!rows.length) throw new Error('当前预设还没有可以保存的开关。');
                const label = makeName(plans, note.value);
                const states = Object.fromEntries(rows.map(row => [row.identifier, Boolean(row.enabled)]));
                await writePlans(manager, name, [...plans, { name: label, states }]);
                preferred = label;
                message = '已保存「' + label + '」。';
                if (name === manager.getSelectedPresetName()) note.value = '';
            } else if (!plan) {
                throw new Error('请选择当前预设中的一个方案。');
            } else if (action === 'apply') {
                message = await applyPlan(plan);
            } else if (action === 'remove') {
                if (!window.confirm('删除方案「' + choice + '」？')) return;
                await writePlans(manager, name, plans.filter(item => item !== plan));
                message = '已删除「' + choice + '」。';
            }
            if (name === manager.getSelectedPresetName()) status.textContent = message;
        } catch (error) {
            if (name === manager.getSelectedPresetName()) status.textContent = '操作未完成。' + error.message;
            console.error('[st-prompt-toggle-plans]', error);
        } finally {
            busy = false;
            refresh(name === manager.getSelectedPresetName() ? preferred : undefined);
            if (status.textContent) feedbackTimer = setTimeout(() => { status.textContent = ''; }, 3500);
        }
    });

    const { eventSource, eventTypes } = context();
    eventSource.on(eventTypes.OAI_PRESET_CHANGED_BEFORE, () => {
        switching = true;
        refresh();
    });
    eventSource.on(eventTypes.OAI_PRESET_CHANGED_AFTER, () => {
        switching = false;
        refresh();
    });
    eventSource.on(eventTypes.APP_READY, () => refresh());
    refresh();
}

jQuery(mount);
