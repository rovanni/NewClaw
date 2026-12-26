import type { CustomProviderConfig, NiveisNoRoteador } from './providerTypes';
export interface NewClawConfig {
    telegramBotToken: string;
    telegramAllowedUserIds: string[];
    discordBotToken?: string;
    discordAllowedGuildIds?: string[];
    discordAllowedUserIds?: string[];
    whatsappPhoneNumber?: string;
    whatsappAllowedJids?: string[];
    whatsappAuthDir?: string;
    signalPhoneNumber?: string;
    signalAllowedNumbers?: string[];
    signalCliPath?: string;
    /** Diretório `--config` do signal-cli — onde ele grava anexos recebidos. Issue 032: sem isto,
     *  o adapter nunca tenta ler bytes de anexo (o caminho padrão do signal-cli varia por SO e
     *  não deve ser adivinhado — ver NUNCA_ADIVINHAR.md). Ausente = comportamento inalterado. */
    signalCliConfigDir?: string;
    language: string;
    defaultProvider: string;
    geminiApiKey?: string;
    deepseekApiKey?: string;
    groqApiKey?: string;
    openrouterApiKey?: string;
    anthropicApiKey?: string;
    /** Modelo escolhido para cada provedor nativo (<PROVEDOR>_MODEL). Ausente = não escolhido — o provedor não responde sem ele. */
    modelosNativos?: import('./ProviderFactory').ModelosNativos;
    ollamaUrl?: string;
    ollamaModel?: string;
    ollamaApiKey?: string;
    maxIterations: number;
    memoryWindowSize: number;
    skillsDir: string;
    tmpDir: string;
    whisperPath: string;
    dashboardPort?: number;
    ownerName?: string;
    ownerUserId?: string;
    ownerLocked?: boolean;
    systemPrompt?: string;
    customModels?: string[];
    /** Pasta onde o usuário guarda arquivos de modelo locais (.gguf). Sempre vazia por padrão e
     *  configurada por quem instala — um caminho embutido no código só funcionaria na máquina de
     *  quem o escreveu, e este projeto é distribuído para Windows, Linux e macOS. */
    localModelsDir?: string;
    /** Modelo de embedding escolhido pelo usuário (EMBED_MODEL). Vazio = embeddings desligados; a busca segue por palavras. */
    embedModel?: string;
    /** Configurações → Validadores (CONFERENCIA_DA_CONVERSA): a conversa direta é conferida contra a evidência? Sem a variável, não. */
    conferenciaDaConversa?: 'ligada' | 'desligada';
    /** Opções extras de carregamento por arquivo de modelo: `{ "modelo.gguf": "-fit off --n-gpu-layers 12" }`.
     *  Nunca vem preenchido de fábrica — o valor certo depende da GPU e da RAM de CADA máquina
     *  (`--n-gpu-layers 12` é a divisão ideal numa placa de 16GB e errada em outra), então é
     *  configuração de ambiente, não conhecimento que o projeto possa distribuir. */
    localModelOptions?: Record<string, string>;
    /** Preferência do Directory Picker (campanha FP–FP.6.3): dentro do que a política do
     *  ambiente (`NEWCLAW_NATIVE_DIRECTORY_PICKER`, lida direto de `process.env`, nunca guardada
     *  aqui) permitir, o operador escolhe se o Wizard tenta o seletor nativo do SO por padrão ou
     *  vai direto pro navegador de pasta web. Persiste mesmo com a política negada — só fica sem
     *  efeito enquanto ela negar, nunca é apagada automaticamente (evita forçar reconfiguração se
     *  a política for religada depois). Ausente = 'native' (tenta nativo quando a política permite
     *  — o comportamento padrão já estabelecido nas sprints de investigação). */
    directoryPickerPreference?: 'native' | 'web';
    /** Mesmo contrato do ProviderFactory (fonte única — antes era uma cópia à mão sem os campos novos, issue 057 G4). */
    customProviders?: CustomProviderConfig[];
    modelRouter?: {
        chat?: string;
        code?: string;
        vision?: string;
        light?: string;
        analysis?: string;
        execution?: string;
        visionServer?: string;
        classifierModel?: string;
        classifierServer?: string;
        // Provider por perfil — se ausente, usa defaultProvider
        provider_chat?: string;
        provider_code?: string;
        provider_vision?: string;
        provider_light?: string;
        provider_analysis?: string;
        provider_execution?: string;
        // Modelos dos componentes internos
        plannerModel?: string;
        riskModel?: string;
        observerModel?: string;
    } & NiveisNoRoteador;   // ADR-062: o nível de raciocínio de cada função, junto do modelo dela
}
