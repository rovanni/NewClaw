/**
 * schedule_tool — Ferramenta para o LLM agendar mensagens recorrentes
 * 
 * Permite ao usuário pedir: "Me mande previsão do tempo às 8h, 12h e 18h"
 * e o LLM cria tarefas agendadas automaticamente.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { SchedulerService, ehDataUnica } from '../services/SchedulerService';
import { errorMessage } from '../shared/errors';
import type { AvisosDoDono, ConversaDoPedido } from '../services/AvisosDoDono';

/**
 * Recibo (ADR-028): o que o disparo vai fazer com o que ficou gravado. ADR-046, D8: o lembrete entrega o texto como está;
 * `custom` manda ao agente a instrução, ou só o rótulo quando ela não veio (o caso da tarefa #1 da produção Windows).
 */
function oQueVaiNoDisparo(tipo: string, paramsGravados: string, rotulo: string): string {
    let mensagem: unknown;
    try { mensagem = (JSON.parse(paramsGravados) as { message?: unknown }).message; } catch { mensagem = undefined; }
    const texto = typeof mensagem === 'string' && mensagem.trim() ? mensagem : null;
    if (tipo === 'reminder') return `\n📝 Vai entregar: "${texto ?? ''}"`;
    if (tipo === 'custom') return `\n🤖 Pedido ao agente no disparo: "${texto ?? rotulo}"`;
    return '';
}

export class ScheduleTool implements ToolExecutor {
    name = 'schedule';
    description = 'Agendar mensagens recorrentes ou lembretes de uma vez só para o usuário. Exemplos: "me mande previsão do tempo às 8h, 12h e 18h", "todo dia às 9h me mande cotação de BTC e ETH", "me lembra de pagar a conta dia 03/12/2026 às 10h" (lembrete de data única: dispara uma vez e se desativa). Ações: create (criar agendamento), list (listar agendamentos), delete (remover), toggle (ativar/desativar), aviso (ver ou trocar por qual canal os avisos chegam).';
    parameters = {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: ['create', 'list', 'delete', 'toggle', 'aviso'],
                description: 'Ação: create (novo agendamento), list (listar), delete (remover), toggle (ativar/desativar), aviso (sem canal: mostra onde os avisos chegam e as opções; com canal: troca, quando o usuário escolheu)'
            },
            // ADR-049, T6 (08/12/2026): o canal é texto, conferido na execução contra as opções medidas nesta instalação
            // (AvisosDoDono.opcoes). Um enum no esquema seria uma lista fixa, e os canais configurados mudam.
            canal: { type: 'string', description: 'aviso: o canal escolhido pelo usuário para receber os avisos, um dos listados por action "aviso" sem canal (ex.: "telegram", "painel").' },
            conversa: { type: 'string', description: 'aviso: a conversa do canal, só quando o canal tem mais de uma e o usuário disse qual.' },
            label: { type: 'string', description: 'Nome/descrição do agendamento (create)' },
            // `time: 9` (número), que o `parseTimeInput` tolera desde 18/11/2026, passa a ser recusado no despacho pela validação
            // de tipo (ADR-046), com a mensagem pedindo texto. Tipo-lista (`['string', 'number']`) não serve: o Gemini manda o
            // esquema como está, e o formato dele aceita um tipo só. Nos goals das duas produções, `time` nunca veio número.
            time: { type: 'string', description: 'Horários. Todo dia: lista só de horários com o mesmo minuto ("8h, 12h, 18h", "8:30", "7:30 e 19:30"). Dia da semana, dia do mês, mês ou intervalo: expressão cron de 5 campos, "minuto hora dia-do-mês mês dia-da-semana" (ex.: "0 9 * * 1" = segundas às 9h; "*/15 * * * *" = a cada 15 min; dia da semana 0 ou 7 = domingo). Uma vez só, numa data: "AAAA-MM-DD HH:MM" na hora local (ex.: "2026-12-03 10:00"), ou ISO 8601 com fuso ("2026-12-03T10:00:00-03:00"). Cron com dia e mês fixos se repete todo ano: para uma data só, use a data.' },
            // ADR-046, D8 (08/12/2026): `reminder` entrega `params.message` como está, sem turno do agente; `custom` é pedido de
            // trabalho ao agente na hora do disparo. Antes não havia lista: um tipo inventado caía em `custom` sem aviso.
            type_action: {
                type: 'string',
                enum: ['reminder', 'custom', 'weather', 'crypto'],
                description: 'Tipo (create). reminder: aviso de texto pronto, entregue como está na hora marcada, sem pesquisar nem executar nada (exige params.message). custom: tarefa para o agente fazer na hora do disparo, com params.message como instrução. weather: previsão do tempo (params.city opcional). crypto: cotações (params.coins opcional).',
            },
            // ADR-046 (teste real, 30/11/2026): o modelo mandou `params` como objeto em 4 de 4 chamadas, quando o esquema pedia
            // texto JSON; cada vez custou um ciclo, e numa delas o planejador desistiu do agendador. Decisão da operadora: o
            // contrato é o objeto, que a ferramenta grava como JSON.
            // ADR-046, D9 (08/12/2026): campos declarados. Sem a lista, o modelo gravou `summary` e `mensagem`, e o disparo, que
            // lê `message`, mandou só o rótulo ao agente (tarefa #1 da produção Windows, 25/10 a 07/12/2026).
            params: {
                type: 'object',
                description: 'Parâmetros do agendamento (create), conforme o tipo.',
                properties: {
                    message: { type: 'string', description: 'reminder: o texto do aviso, entregue como está. custom: a instrução para o agente na hora do disparo.' },
                    city: { type: 'string', description: 'weather: cidade da previsão.' },
                    coins: { type: 'array', items: { type: 'string' }, description: 'crypto: moedas, ex.: ["bitcoin", "ethereum"].' },
                },
            },
            task_id: { type: 'number', description: 'ID da tarefa (delete/toggle)' },
            active: { type: 'boolean', description: 'Ativar ou desativar (toggle)' }
        },
        required: ['action']
    };

    private scheduler: SchedulerService;
    private currentChatId: string = '';
    private currentChannel: string = 'telegram';
    private currentUserId: string | undefined;
    private avisos?: AvisosDoDono;

    /**
     * `avisos` (ADR-049): onde chegam os avisos do dono. Sem ele (testes antigos), a tarefa fica na conversa do pedido, como
     * antes da ADR-049.
     */
    constructor(scheduler: SchedulerService, avisos?: AvisosDoDono) {
        this.scheduler = scheduler;
        this.avisos = avisos;
    }

    setContext(chatId: string, channel?: string, userId?: string): void {
        this.currentChatId = chatId;
        this.currentChannel = channel || 'telegram';
        this.currentUserId = userId;
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        try {
            const action = args.action;

            // S489: campo fora do esquema (`frequency`, `day`) é recusado antes de chegar aqui, para todas as ferramentas
            // (`validateToolArgs`, ToolRegistry.ts; decisão da operadora de 19/11/2026).

            // Etapa 4 (19/11/2026): o modelo mandou `chat_id: "-100643661514"` (inventado) e a tarefa nasceu para esse destino.
            // O destino e a dona da tarefa são SEMPRE a conversa do pedido (setContext); `chat_id` saiu do esquema e é recusado.
            const chatId = this.currentChatId;
            if (!chatId) return { success: false, error: 'A conversa deste pedido não é conhecida; nada foi feito.', output: '' };
            const origem: ConversaDoPedido = { canal: this.currentChannel, conversa: chatId, usuario: this.currentUserId };
            // ADR-049, T4: o dono enxerga, de qualquer conversa dele, os agendamentos que seguem o canal dos avisos.
            const doDono = this.avisos ? this.avisos.ehDoDono(origem) : false;
            const visivel = (tarefa: { chat_id: string; segue_aviso_do_dono?: number }) => tarefa.chat_id === chatId || (doDono && tarefa.segue_aviso_do_dono === 1);
            /** Só tarefas desta conversa (ou do dono, na conversa dele): outra conversa não lista, apaga nem liga/desliga o que não é dela. */
            const daConversa = (id: number) => { const tarefa = this.scheduler.getTask(id); return tarefa && visivel(tarefa) ? tarefa : undefined; };

            if (action === 'aviso') {
                if (!this.avisos) return { success: false, output: '', error: 'Esta instalação não tem a escolha do canal dos avisos; nada foi feito.' };
                if (!args.canal) {
                    const pref = this.avisos.preferencia();
                    const atual = pref ? `📨 Os avisos chegam em: ${this.avisos.descrever(pref)}.` : '📨 Os avisos ainda não têm canal escolhido.';
                    return { success: true, output: `${atual} Opções: ${this.avisos.descreverOpcoes()}.` };
                }
                const r = this.avisos.trocar(String(args.canal), args.conversa ? String(args.conversa) : undefined, origem, `conversa ${origem.canal}:${chatId}`);
                if (!r.ok) return { success: false, output: '', error: `Canal dos avisos não trocado: ${r.erro}. Nada foi feito.` };
                return {
                    success: true,
                    output: `✅ Os avisos agendados passam a chegar em: ${this.avisos.descrever(r.preferencia)}. Vale também para os agendamentos que já existem.`,
                    alteracao: `Trocou o canal dos avisos para ${this.avisos.descrever(r.preferencia)}`,
                };
            }

            if (action === 'create') {
                // ADR-049, D1: o primeiro agendamento do dono sem canal escolhido para: o agente pergunta e grava com "aviso".
                if (this.avisos && doDono && !this.avisos.preferencia()) return {
                    success: false, output: '',
                    error: `Os avisos ainda não têm canal escolhido. Pergunte ao usuário por qual canal quer receber os avisos (a escolha é dele: não escolha por ele, nem com uma opção só), grave a resposta dele com action "aviso" e canal, e depois crie o agendamento. Opções: ${this.avisos.descreverOpcoes()}. Nada foi feito.`,
                };
                if (!args.time) return { success: false, error: 'Informe os horários. Ex: "8h, 12h, 18h"', output: '' };

                const cronExpr = this.scheduler.parseTimeInput(args.time);
                if (!cronExpr) return {
                    success: false, output: '',
                    error: `Horário não aceito: "${args.time}". Formatos aceitos: lista só de horários, todo dia, com o mesmo minuto ("8h, 12h, 18h", "8:30"); ou expressão cron de 5 campos ("0 9 * * 1" = segundas às 9h); ou uma vez só, numa data, "AAAA-MM-DD HH:MM" na hora local ("2026-12-03 10:00") ou ISO 8601 com fuso ("2026-12-03T10:00:00-03:00"). Horários com minutos diferentes precisam de um agendamento cada.`,
                };

                // O tipo (objeto) já foi conferido no despacho (`validateToolArgs`). Aqui confere de novo, para quem chama a
                // ferramenta direto: o disparo faz `JSON.parse` do que foi gravado, e texto solto ("Lembrete: pagar…", teste
                // real de 30/11/2026) cairia na hora de avisar, sem enviar nada.
                const params = args.params;
                if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) return {
                    success: false, output: '',
                    error: `"params" precisa ser um objeto, ex.: {"message": "Pagar a conta"}; veio ${Array.isArray(params) ? 'lista' : typeof params === 'string' ? 'texto' : typeof params}. Nada foi feito.`,
                };

                // O lembrete é entregue como está (D8): sem texto, não há o que entregar.
                if (args.type_action === 'reminder' && !(typeof params?.message === 'string' && params.message.trim())) return {
                    success: false, output: '',
                    error: 'O tipo "reminder" entrega params.message como está, e ele veio vazio. Mande o texto do aviso em params.message, ex.: {"message": "Pagar a conta de luz"}. Nada foi feito.',
                };

                // Sem `type_action`, o tipo sai do rótulo; o `params` que veio vale (antes era descartado e a mensagem do
                // modelo sumia, revisão da ADR-046).
                const doRotulo = this.scheduler.parseActionType(args.label || String(args.time));
                const actionInfo = args.type_action
                    ? { action_type: args.type_action, action_params: params ? JSON.stringify(params) : '{}' }
                    : { action_type: doRotulo.action_type, action_params: params ? JSON.stringify(params) : doRotulo.action_params };

                const label = args.label || `Agendamento ${actionInfo.action_type}`;

                // O passo repetido criava o agendamento de novo, e a pessoa recebia tudo em dobro (produção, 28/12/2026). Igual é o
                // mesmo horário, tipo, conteúdo e destino, ligado; o rótulo não conta. Outro texto no mesmo horário é outro
                // agendamento: se é repetição, quem sabe é o agente, que recebe o fato no recibo.
                const noHorario = this.scheduler.listTasks().filter(t => t.active && visivel(t) && t.cron_expr === cronExpr);
                const igual = noHorario.find(t => t.action_type === actionInfo.action_type && t.action_params === actionInfo.action_params
                    && t.chat_id === chatId && t.channel === this.currentChannel);
                if (igual) return {
                    success: true,
                    output: `✅ Este agendamento já existe e está ativo; nada novo foi criado.\n📋 ID: #${igual.id}\n🏷️ ${igual.label}\n⏰ ${this.scheduler.describeCron(cronExpr)}${oQueVaiNoDisparo(igual.action_type, igual.action_params, igual.label)}`,
                };

                const task = this.scheduler.createTask(
                    chatId, label, cronExpr,
                    actionInfo.action_type, actionInfo.action_params,
                    this.currentChannel, doDono
                );

                const timeDesc = this.scheduler.describeCron(cronExpr);
                const umaVez = ehDataUnica(cronExpr);
                const outros = noHorario.length > 0 ? `\n\nℹ️ Já havia no mesmo horário: ${noHorario.map(t => `#${t.id} "${t.label}"`).join(', ')}. Se for repetido, remova um dos dois.` : '';
                // ADR-028 (18/11/2026): o recibo diz o que ficou gravado, com o horário que vai valer. Caso real
                // (instância isolada, Bonsai 27B): o pedido era "toda segunda às 9h", a tarefa nasceu diária, o objetivo
                // terminou em falha e a resposta não contava que a tarefa diária tinha ficado ativa.
                return {
                    success: true,
                    output: `✅ Agendamento criado!\n📋 ID: #${task.id}\n🏷️ ${label}\n⏰ ${timeDesc}\n📌 Tipo: ${actionInfo.action_type}${oQueVaiNoDisparo(actionInfo.action_type, actionInfo.action_params, label)}${this.avisos ? `\n📨 O aviso chega em: ${this.avisos.descrever(this.avisos.destinoDoDisparo(task))}` : ''}\n\n${umaVez ? 'Vou te avisar nesse horário, uma vez só; depois o lembrete fica desativado na lista.' : 'Vou te enviar automaticamente nesses horários!'}${outros}`,
                    alteracao: `Criou o agendamento "${label}" (#${task.id}), ativo: ${timeDesc}`,
                };
            }

            if (action === 'list') {
                const tasks = this.scheduler.listTasks().filter(visivel);

                if (tasks.length === 0) {
                    return { success: true, output: '📭 Nenhum agendamento ativo.' };
                }

                const lines = tasks.map(t => {
                    const timeDesc = this.scheduler.describeCron(t.cron_expr);
                    const status = t.active ? '🟢' : '🔴';
                    const lastRun = t.last_run ? `(último: ${t.last_run})` : '';
                    return `${status} #${t.id} — ${t.label}\n   ⏰ ${timeDesc} | ${t.action_type} ${lastRun}`;
                });

                return { success: true, output: `📋 Seus agendamentos:\n\n${lines.join('\n\n')}` };
            }

            if (action === 'delete') {
                if (!args.task_id) return { success: false, error: 'Informe o task_id para deletar.', output: '' };
                // O nome é lido antes de apagar: depois, só a ferramenta saberia qual era (ADR-028).
                const antes = daConversa(args.task_id);
                const deleted = antes ? this.scheduler.deleteTask(args.task_id) : false;
                if (deleted) {
                    return {
                        success: true, output: `✅ Agendamento #${args.task_id} removido.`,
                        alteracao: antes ? `Apagou o agendamento "${antes.label}" (#${args.task_id})` : `Apagou o agendamento #${args.task_id}`,
                    };
                }
                return { success: false, error: `Agendamento #${args.task_id} não encontrado.`, output: '' };
            }

            if (action === 'toggle') {
                if (!args.task_id) return { success: false, error: 'Informe o task_id e active (true/false).', output: '' };
                const active = args.active !== false;
                const task = daConversa(args.task_id) ? this.scheduler.toggleTask(args.task_id, active) : undefined;
                if (task) {
                    return {
                        success: true, output: `✅ Agendamento #${args.task_id} ${active ? 'ativado 🟢' : 'desativado 🔴'}.`,
                        alteracao: `${active ? 'Ativou' : 'Desativou'} o agendamento "${task.label}" (#${args.task_id})`,
                    };
                }
                return { success: false, error: `Agendamento #${args.task_id} não encontrado.`, output: '' };
            }

            return { success: false, error: `Ação "${action}" inválida.`, output: '' };

        } catch (error) {
            return { success: false, output: '', error: `Erro: ${errorMessage(error)}` };
        }
    }
}