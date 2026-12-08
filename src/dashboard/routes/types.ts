import { AgentController, NewClawConfig } from '../../core/AgentController';
import { ProviderFactory } from '../../core/ProviderFactory';
import { ModelRegistryService } from '../../core/ModelRegistryService';
import { MemoryManager } from '../../memory/MemoryManager';
import { MemoryCurator } from '../../memory/MemoryCurator';
import { EmbeddingService } from '../../memory/EmbeddingService';
import { ClassificationMemory } from '../../memory/ClassificationMemory';
import { DecisionMemory } from '../../memory/DecisionMemory';
import { SkillInstaller } from '../../skills/SkillInstaller';
import type { OwnerProfileService } from '../../services/OwnerProfileService';
import type { AvisosDoDono } from '../../services/AvisosDoDono';
import type { SkillLearner } from '../../loop/SkillLearner';
export interface DashboardContext {
    controller?: AgentController;
    providerFactory?: ProviderFactory;
    modelRegistryService?: ModelRegistryService;
    memoryManager?: MemoryManager;
    memoryCurator?: MemoryCurator;
    embeddingService?: EmbeddingService;
    classificationMemory?: ClassificationMemory;
    decisionMemory?: DecisionMemory;
    skillInstaller?: SkillInstaller;
    skillLearner?: SkillLearner;
    ownerProfileService?: OwnerProfileService;
    /** ADR-049: canal dos avisos agendados e avisos gravados para o painel. */
    avisosDoDono?: AvisosDoDono;
    config: NewClawConfig;
}

export type ExtendedConfig = NewClawConfig
export interface DashboardNode { id: string; type: string; name: string; content: string; [key: string]: unknown }
export interface DashboardEdge { from_node: string; to_node: string; relation: string; weight: number; confidence?: number; [key: string]: unknown }
