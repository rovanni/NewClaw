import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { errorMessage } from '../../shared/errors';
import { createLogger } from '../../shared/AppLogger';
import { DashboardContext, ExtendedConfig } from './types';
import { MAX_UPLOAD_FILES } from './chat';
import { isNativePickerPolicyAllowed } from '../../core/DirectoryPickerService';
import { applyEnvUpdates } from '../../shared/envSerializer';
import { VARIAVEL_DO_MODELO_NATIVO, type ModelosNativos } from '../../core/ProviderFactory';
import { FUNCOES_COM_NIVEL, VARIAVEL_DO_NIVEL, chaveDoNivel } from '../../core/providerTypes';

const log = createLogger('Dashboardserver');

/**
 * Grava a config em `.env`. Devolve as chaves que NÃO puderam ser escritas com segurança (ver
 * `shared/envSerializer.ts`) — nunca fica silencioso sobre isso; quem chama deve reportar.
 *
 * `null` (distinto de `[]`) significa falha TOTAL — nada foi persistido (erro de I/O, ou uma
 * exceção construindo os próprios valores). Achado na revisão de código desta campanha: antes o
 * `catch` devolvia `[]`, indistinguível de "gravou tudo com sucesso" — o chamador (rota abaixo)
 * respondia `{success:true}` sem aviso nenhum mesmo quando o `.env` inteiro não tinha sido tocado.
 */
export function persistConfigToEnv(ctx: DashboardContext): string[] | null {
    try {
        const envPath = path.join(process.cwd(), '.env');

        let envContent = '';
        if (fs.existsSync(envPath)) {
            envContent = fs.readFileSync(envPath, 'utf-8');
        }

        const updates: Record<string, string> = {
            'DEFAULT_PROVIDER': ctx.config.defaultProvider,
            'APP_LANG': ctx.config.language,
            'OLLAMA_MODEL': ctx.config.ollamaModel || '',
            'OLLAMA_URL': ctx.config.ollamaUrl || 'http://localhost:11434',
            'MAX_ITERATIONS': String(ctx.config.maxIterations),
            'MEMORY_WINDOW_SIZE': String(ctx.config.memoryWindowSize),
            'TELEGRAM_ALLOWED_USER_IDS': ctx.config.telegramAllowedUserIds.join(','),
            'MODEL_CHAT': ctx.config.modelRouter?.chat || '',
            'MODEL_CODE': ctx.config.modelRouter?.code || '',
            'MODEL_VISION': ctx.config.modelRouter?.vision || '',
            'MODEL_LIGHT': ctx.config.modelRouter?.light || '',
            'MODEL_ANALYSIS': ctx.config.modelRouter?.analysis || '',
            'MODEL_EXECUTION': ctx.config.modelRouter?.execution || '',
            'VISION_SERVER': ctx.config.modelRouter?.visionServer || '',
            'CLASSIFIER_MODEL': ctx.config.modelRouter?.classifierModel || '',
            'CLASSIFIER_SERVER': ctx.config.modelRouter?.classifierServer || '',
            'CUSTOM_MODELS':      (ctx.config.customModels || []).join(','),
            'LOCAL_MODELS_DIR':   ctx.config.localModelsDir || '',
            'EMBED_MODEL':        ctx.config.embedModel || '',
            'CONFERENCIA_DA_CONVERSA': ctx.config.conferenciaDaConversa === 'ligada' ? 'ligada' : 'desligada',
            'DIRECTORY_PICKER_PREFERENCE': ctx.config.directoryPickerPreference || 'native',
            'LOCAL_MODEL_OPTIONS': JSON.stringify(ctx.config.localModelOptions || {}),
            'CUSTOM_PROVIDERS':   JSON.stringify(ctx.config.customProviders || []),
            'PROVIDER_CHAT':      ctx.config.modelRouter?.provider_chat      || '',
            'PROVIDER_CODE':      ctx.config.modelRouter?.provider_code      || '',
            'PROVIDER_VISION':    ctx.config.modelRouter?.provider_vision    || '',
            'PROVIDER_LIGHT':     ctx.config.modelRouter?.provider_light     || '',
            'PROVIDER_ANALYSIS':  ctx.config.modelRouter?.provider_analysis  || '',
            'PROVIDER_EXECUTION': ctx.config.modelRouter?.provider_execution || '',
            'PLANNER_MODEL':      ctx.config.modelRouter?.plannerModel       || '',
            'RISK_MODEL':         ctx.config.modelRouter?.riskModel          || '',
            'OBSERVER_MODEL':     ctx.config.modelRouter?.observerModel      || '',
        };

        updates['OLLAMA_API_KEY']     = ctx.config.ollamaApiKey     || '';
        updates['GEMINI_API_KEY']     = ctx.config.geminiApiKey     || '';
        updates['DEEPSEEK_API_KEY']   = ctx.config.deepseekApiKey   || '';
        updates['GROQ_API_KEY']       = ctx.config.groqApiKey       || '';
        updates['OPENROUTER_API_KEY'] = ctx.config.openrouterApiKey || '';
        updates['ANTHROPIC_API_KEY'] = ctx.config.anthropicApiKey || '';
        updates['SYSTEM_PROMPT']      = ctx.config.systemPrompt     || '';
        // O modelo escolhido para cada provedor nativo (diretiva de 14/10/2026: nenhum modelo no código).
        for (const [provedor, variavel] of Object.entries(VARIAVEL_DO_MODELO_NATIVO)) {
            updates[variavel] = ctx.config.modelosNativos?.[provedor as keyof ModelosNativos] || '';
        }
        // ADR-062: o nível de raciocínio de cada função (vazio = o padrão do modelo).
        for (const funcao of FUNCOES_COM_NIVEL) updates[VARIAVEL_DO_NIVEL[funcao]] = ctx.config.modelRouter?.[chaveDoNivel(funcao)] || '';

        try {
            const mm = ctx.controller ? (ctx.controller as unknown as { memory?: { db?: import('better-sqlite3').Database } }).memory : null;
            if (mm && mm.db) {
                mm.db.prepare('UPDATE agent_config SET is_active = 0').run();
                mm.db.prepare('INSERT INTO agent_config (config_json, is_active) VALUES (?, 1)').run(JSON.stringify(ctx.config));
            }
        } catch { /* DB not available, skip */ }

        const { content: newEnvContent, rejected } = applyEnvUpdates(envContent, updates);

        fs.writeFileSync(envPath, newEnvContent);
        const written = Object.keys(updates).filter(k => !rejected.includes(k));
        log.info(`Persisted to .env: ${written.join(', ')}`);
        if (rejected.length > 0) {
            // Nunca silencioso: um valor sem representação fiel no .env NÃO é escrito (o anterior
            // permanece) — quem chama (a rota abaixo) precisa saber pra reportar ao operador,
            // em vez de deixar a UI achar que salvou algo que na verdade ficou de fora.
            log.error(`.env NÃO atualizado para (valor sem round-trip seguro, mantido o anterior): ${rejected.join(', ')}`);
        }
        return rejected;
    } catch (error) {
        log.error(`Failed to persist .env: ${errorMessage(error)}`);
        return null;
    }
}

/**
 * Loga o resultado de `persistConfigToEnv()` nas rotas que não têm um campo de resposta dedicado
 * pra isso (`routes/providers.ts`) — achado na revisão de código: 5 pontos de chamada lá
 * descartavam o retorno, então um valor sem round-trip seguro (ex.: um `baseUrl`/`apiKey` de
 * provider custom com aspas e quebra de linha) ficava de fora do `.env` sem NENHUM log. Extraído
 * aqui, um só lugar, em vez de repetir a mesma checagem de 3 linhas em cada uma das 5 chamadas.
 */
export function logEnvPersistResult(result: string[] | null, context: string): void {
    if (result === null) {
        log.error(`[${context}] .env não foi atualizado — falha ao persistir (ver log anterior).`);
    } else if (result.length > 0) {
        log.warn(`[${context}] .env NÃO atualizado para (valor sem round-trip seguro): ${result.join(', ')}`);
    }
}

export function createConfigRouter(ctx: DashboardContext): Router {
    const router = Router();

    router.get('/', (_req: Request, res: Response) => {
        const ollama = ctx.config.ollamaUrl ? ctx.providerFactory?.getOllamaProvider() : undefined;
        res.json({
            success: true,
            config: {
                language: ctx.config.language,
                // Teto de anexos por mensagem — a interface lê daqui em vez de repetir o número.
                maxAttachmentsPerMessage: MAX_UPLOAD_FILES,
                defaultProvider: ctx.config.defaultProvider,
                currentModel: ctx.providerFactory?.getCurrentModel() || ctx.config.ollamaModel || 'unknown',
                maxIterations: ctx.config.maxIterations,
                memoryWindowSize: ctx.config.memoryWindowSize,
                whisperPath: ctx.config.whisperPath,
                ollamaUrl: ctx.config.ollamaUrl,
                ollamaModel: ctx.config.ollamaModel || ollama?.getModel() || '',   // issue 068: vazio = não escolhido
                ollamaApiKey: ctx.config.ollamaApiKey ? '••••' : '',
                systemPrompt: ctx.config.systemPrompt || '',
                telegramAllowedUserIds: ctx.config.telegramAllowedUserIds.join(','),
                hasGeminiKey: !!ctx.config.geminiApiKey,
                hasDeepseekKey: !!ctx.config.deepseekApiKey,
                hasGroqKey: !!ctx.config.groqApiKey,
                hasOpenrouterKey: !!ctx.config.openrouterApiKey,
                hasAnthropicKey: !!ctx.config.anthropicApiKey,
                hasOllamaApiKey: !!ctx.config.ollamaApiKey,
                modelRouter: ctx.config.modelRouter || {},
                localModelsDir: ctx.config.localModelsDir || '',
                modelosNativos: ctx.config.modelosNativos || {},
                embedModel: ctx.config.embedModel || '',
                conferenciaDaConversa: ctx.config.conferenciaDaConversa === 'ligada' ? 'ligada' : 'desligada',
                localModelOptions: ctx.config.localModelOptions || {},
                customProviders: (ctx.config.customProviders || []).map(p => ({ label: p.label, baseUrl: p.baseUrl, hasKey: !!p.apiKey, model: p.model, thinking: p.thinking })),
                // Política (ENV, nunca guardada em config — lida ao vivo) + preferência (persistida).
                // Wizard usa isto pra decidir se tenta o seletor nativo do SO sem precisar de uma
                // sondagem própria a cada render — a sondagem real só acontece dentro da própria
                // tentativa (POST /api/models/local/native-picker), nunca aqui.
                directoryPicker: {
                    policyAllowed: isNativePickerPolicyAllowed(),
                    preference: ctx.config.directoryPickerPreference || 'native',
                },
            }
        });
    });

    router.post('/', (req: Request, res: Response) => {
        const { language, defaultProvider, maxIterations, memoryWindowSize, systemPrompt, ollamaModel, ollamaApiKey, ollamaUrl, telegramAllowedUserIds, modelRouter,
                localModelsDir, localModelOptions, geminiKey, deepseekKey, groqKey, openrouterKey, anthropicKey, directoryPickerPreference, modelosNativos, embedModel,
                conferenciaDaConversa } = req.body;

        log.info(`POST /api/config — ollamaModel="${ollamaModel}" provider="${defaultProvider}"`);

        if (language) ctx.config.language = language;
        // !== undefined e não truthy: string vazia significa "limpar a pasta configurada", uma
        // escolha legítima do usuário, e um `if (localModelsDir)` a descartaria calado.
        if (localModelsDir !== undefined) ctx.config.localModelsDir = String(localModelsDir).trim();
        // Modelos escolhidos pelo usuário — valem na hora. Só os provedores conhecidos; string vazia = "nenhum escolhido".
        if (modelosNativos && typeof modelosNativos === 'object') {
            const atuais: ModelosNativos = { ...(ctx.config.modelosNativos || {}) };
            for (const provedor of Object.keys(VARIAVEL_DO_MODELO_NATIVO) as Array<keyof ModelosNativos>) {
                const valor = (modelosNativos as Record<string, unknown>)[provedor];
                if (typeof valor !== 'string') continue;
                atuais[provedor] = valor.trim();
                ctx.providerFactory?.setModeloNativo(provedor, valor.trim());
            }
            ctx.config.modelosNativos = atuais;
        }
        if (typeof embedModel === 'string') {
            ctx.config.embedModel = embedModel.trim();
            process.env.EMBED_MODEL = ctx.config.embedModel;   // lido a cada uso (modeloDeEmbedding)
        }
        if (conferenciaDaConversa !== undefined) {
            if (conferenciaDaConversa !== 'ligada' && conferenciaDaConversa !== 'desligada') {
                return res.status(400).json({ success: false, error: 'conferenciaDaConversa aceita só "ligada" ou "desligada".' });
            }
            ctx.config.conferenciaDaConversa = conferenciaDaConversa;
            process.env.CONFERENCIA_DA_CONVERSA = conferenciaDaConversa;   // lido a cada turno (AgentLoop.conferenciaDaConversaLigada)
            log.info(`Conferência da conversa: ${conferenciaDaConversa}`);
        }
        // Objeto inteiro substitui o anterior: a UI sempre manda o mapa completo, e um merge aqui
        // impediria APAGAR as opções de um modelo (a chave removida simplesmente não chegaria).
        if (localModelOptions && typeof localModelOptions === 'object') ctx.config.localModelOptions = localModelOptions;
        // Preferência nunca é rejeitada por política negada — persiste sempre (FP.6.3: "preserva a
        // intenção do operador mesmo com a política desligada agora, sem efeito até ela religar").
        if (directoryPickerPreference === 'native' || directoryPickerPreference === 'web') {
            ctx.config.directoryPickerPreference = directoryPickerPreference;
        }
        if (systemPrompt !== undefined) ctx.config.systemPrompt = systemPrompt;
        if (maxIterations) ctx.config.maxIterations = parseInt(String(maxIterations));
        if (memoryWindowSize) ctx.config.memoryWindowSize = parseInt(String(memoryWindowSize));

        if (telegramAllowedUserIds !== undefined) {
            ctx.config.telegramAllowedUserIds = String(telegramAllowedUserIds).split(',').map(id => id.trim()).filter(id => id);
            log.info(`Telegram whitelist updated: ${ctx.config.telegramAllowedUserIds.join(', ')}`);
            log.info(`💡 Para gerenciar usuários autorizados e outras configurações, acesse o Dashboard em: http://localhost:${ctx.config.dashboardPort || 3090}/config`);
        }

        if (defaultProvider) {
            try {
                ctx.providerFactory?.setDefaultProvider(defaultProvider);
                ctx.config.defaultProvider = defaultProvider;
                log.info(`Provider switched to: ${defaultProvider}`);
            } catch (err) {
                log.error(`Provider switch failed: ${errorMessage(err)}`);
                return res.status(400).json({ success: false, error: errorMessage(err) });
            }
        }

        if (ollamaModel) {
            const previousModel = ctx.config.ollamaModel;
            ctx.config.ollamaModel = ollamaModel;
            const ollama = ctx.providerFactory?.getOllamaProvider();
            if (ollama) {
                ollama.setModel(ollamaModel);
                log.info(`Ollama model switched: ${previousModel} → ${ollamaModel}`);
            } else {
                log.warn(`Ollama provider not available for model switch`);
            }
        }

        if (ollamaUrl) {
            ctx.config.ollamaUrl = ollamaUrl;
            log.info(`Ollama URL changed: ${ollamaUrl}`);
            const ollama = ctx.providerFactory?.getOllamaProvider();
            if (ollama) ollama.setBaseUrl(ollamaUrl);
        }

        if (ollamaApiKey) {
            ctx.config.ollamaApiKey = ollamaApiKey;
        }

        if (modelRouter) {
            ctx.config.modelRouter = { ...(ctx.config.modelRouter || {}), ...modelRouter };
            log.info(`ModelProfileRegistry updated: ${JSON.stringify(ctx.config.modelRouter)}`);
        }

        if (geminiKey)     { ctx.config.geminiApiKey     = geminiKey;     ctx.providerFactory?.updateCredential('geminiKey', geminiKey); }
        if (deepseekKey)   { ctx.config.deepseekApiKey   = deepseekKey;   ctx.providerFactory?.updateCredential('deepseekKey', deepseekKey); }
        if (groqKey)       { ctx.config.groqApiKey       = groqKey;       ctx.providerFactory?.updateCredential('groqKey', groqKey); }
        if (openrouterKey) { ctx.config.openrouterApiKey = openrouterKey; ctx.providerFactory?.updateCredential('openrouterKey', openrouterKey); }
        if (anthropicKey)  { ctx.config.anthropicApiKey  = anthropicKey;  ctx.providerFactory?.updateCredential('anthropicKey', anthropicKey); }

        if (ctx.controller) {
            const loop = (ctx.controller as unknown as { agentLoop: { updateConfig?: (cfg: Record<string, unknown>) => void } }).agentLoop;
            if (loop && typeof loop.updateConfig === 'function') {
                loop.updateConfig({
                    maxIterations: ctx.config.maxIterations,
                    systemPrompt: ctx.config.systemPrompt || '',
                    modelRouter: ctx.config.modelRouter
                });
            }
        }

        const envRejected = persistConfigToEnv(ctx);

        const safeConfig = {
            language: ctx.config.language,
            defaultProvider: ctx.config.defaultProvider,
            currentModel: ctx.providerFactory?.getCurrentModel() || ctx.config.ollamaModel,
            maxIterations: ctx.config.maxIterations,
            memoryWindowSize: ctx.config.memoryWindowSize,
            ollamaUrl: ctx.config.ollamaUrl,
            ollamaModel: ctx.config.ollamaModel,
            telegramAllowedUserIds: ctx.config.telegramAllowedUserIds.join(','),
            systemPrompt: ctx.config.systemPrompt || '',
            hasGeminiKey: !!ctx.config.geminiApiKey,
            hasDeepseekKey: !!ctx.config.deepseekApiKey,
            hasGroqKey: !!ctx.config.groqApiKey,
            hasOpenrouterKey: !!ctx.config.openrouterApiKey,
            hasAnthropicKey: !!ctx.config.anthropicApiKey,
            hasOllamaApiKey: !!ctx.config.ollamaApiKey,
            modelRouter: ctx.config.modelRouter || {}
        };
        // envRejected nunca fica escondido do operador — um campo que não pôde ser gravado no
        // .env com segurança (ver shared/envSerializer.ts) precisa aparecer na resposta, mesmo
        // que a UI hoje não tenha um toast dedicado pra isso; melhor um campo ignorável do que
        // nenhuma forma de descobrir por que uma mudança "salva" não sobreviveu ao restart.
        // `null` (achado na revisão de código) é falha TOTAL — nada foi persistido — distinto de
        // `[]` (gravou tudo) e de uma lista não-vazia (só alguns campos ficaram de fora).
        res.json({
            success: true,
            config: safeConfig,
            ...(envRejected === null
                ? { envError: 'Falha ao gravar .env — as mudanças podem não sobreviver a um restart. Ver logs do servidor.' }
                : envRejected.length > 0
                    ? { envWarnings: { rejected: envRejected, message: 'Alguns valores não puderam ser salvos no .env com segurança (formato incompatível) — o valor anterior foi mantido.' } }
                    : {}),
        });
    });

    /**
     * Busca por significado (EMBED_MODEL). Um usuário leigo não sabe se o modelo que digitou existe, está baixado ou serve
     * para isso — por isso a escolha só vale depois de um TESTE de verdade (`verificar`: lista do Ollama + um vetor gerado):
     *   POST /embeddings/testar    { modelo } — só testa, não muda nada;
     *   POST /embeddings/ativar    { modelo } — testa; passando, grava a escolha e prepara a memória (gera os vetores);
     *   POST /embeddings/desativar           — volta à busca só por palavras;
     *   POST /embeddings/reindex             — prepara de novo com o modelo atual (apaga vetores de outro modelo);
     *   GET  /embeddings/status              — situação: modelo, lembranças prontas/total, preparando, última falha.
     */
    const servicoDeEmbedding = () => ctx.controller?.getMemory()?.getEmbeddingService() ?? null;
    let reindexando = false;
    let ultimaFalha = '';

    /** Gera, em segundo plano, os vetores que faltam com o modelo atual. Devolve na hora quantos ficaram na fila. */
    const prepararMemoria = (svc: NonNullable<ReturnType<typeof servicoDeEmbedding>>) => {
        if (reindexando) return { emAndamento: true, descartados: 0, pendentes: svc.pendentes() };
        const descartados = svc.descartarDeOutroModelo();
        const pendentes = svc.pendentes();
        reindexando = true;
        ultimaFalha = '';
        (async () => {
            try {
                let feitos = 0;
                let lote = 0;
                do { lote = await svc.embedMissing(50); feitos += lote; } while (lote > 0);
                log.info(`[EMBEDDINGS] reindexação concluída: ${feitos} vetores com ${svc.getModel()} (${descartados} de outro modelo descartados; ${svc.pendentes()} sem vetor)`);
            } catch (e) {
                ultimaFalha = errorMessage(e);
                log.error(`[EMBEDDINGS] reindexação falhou: ${ultimaFalha}`);
            } finally { reindexando = false; }
        })();
        return { emAndamento: false, descartados, pendentes };
    };

    const gravarModelo = (modelo: string) => {
        ctx.config.embedModel = modelo;
        process.env.EMBED_MODEL = modelo;   // lido a cada uso (modeloDeEmbedding)
        const rejeitados = persistConfigToEnv(ctx);
        return rejeitados === null ? { envError: 'Falha ao gravar .env — a escolha vale até reiniciar. Ver logs do servidor.' } : {};
    };

    router.post('/embeddings/testar', async (req: Request, res: Response) => {
        const svc = servicoDeEmbedding();
        if (!svc) return res.status(500).json({ success: false, error: 'memória indisponível' });
        const modelo = typeof req.body?.modelo === 'string' ? req.body.modelo : '';
        res.json({ success: true, verificacao: await svc.verificar(modelo), modelosDeBusca: await svc.modelosDeBuscaBaixados() });
    });

    router.post('/embeddings/ativar', async (req: Request, res: Response) => {
        const svc = servicoDeEmbedding();
        if (!svc) return res.status(500).json({ success: false, error: 'memória indisponível' });
        const modelo = typeof req.body?.modelo === 'string' ? req.body.modelo.trim() : '';
        const verificacao = await svc.verificar(modelo);
        if (!verificacao.ok) {
            return res.json({ success: false, error: 'o teste do modelo não passou', verificacao, modelosDeBusca: await svc.modelosDeBuscaBaixados() });
        }
        const gravacao = gravarModelo(modelo);
        log.info(`[EMBEDDINGS] busca por significado ativada com "${modelo}" (${verificacao.dimensoes} dimensões)`);
        res.json({ success: true, verificacao, ...prepararMemoria(svc), ...gravacao });
    });

    router.post('/embeddings/desativar', (_req: Request, res: Response) => {
        const gravacao = gravarModelo('');
        log.info('[EMBEDDINGS] busca por significado desligada — a memória segue com busca por palavras');
        res.json({ success: true, ...gravacao });
    });

    router.post('/embeddings/reindex', async (_req: Request, res: Response) => {
        const svc = servicoDeEmbedding();
        if (!svc) return res.status(500).json({ success: false, error: 'memória indisponível' });
        if (!svc.getModel()) return res.status(400).json({ success: false, error: 'Nenhum modelo de busca por significado escolhido.' });
        const verificacao = await svc.verificar();
        if (!verificacao.ok) return res.json({ success: false, error: 'o teste do modelo não passou', verificacao });
        res.json({ success: true, modelo: svc.getModel(), ...prepararMemoria(svc) });
    });

    router.get('/embeddings/status', async (_req: Request, res: Response) => {
        const svc = servicoDeEmbedding();
        if (!svc) return res.status(500).json({ success: false, error: 'memória indisponível' });
        res.json({
            success: true, modelo: svc.getModel(), ...svc.contagem(), pendentes: svc.pendentes(), reindexando, ultimaFalha,
            modelosDeBusca: await svc.modelosDeBuscaBaixados(),
        });
    });

    router.get('/history', (_req: Request, res: Response) => {
        try {
            const mm = ctx.controller?.getMemory() ?? null;
            if (!mm) return res.status(500).json({ error: 'DB not available' });
            const history = mm.getDashboardRepository().getConfigHistory();
            res.json({ success: true, history });
        } catch (err) {
            res.status(500).json({ error: errorMessage(err) });
        }
    });

    return router;
}

export { ExtendedConfig };
