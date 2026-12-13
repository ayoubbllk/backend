import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { type ELDHistogram, monitorEventLoopDelay } from 'node:perf_hooks';
import type { Surface } from '@erp/kernel';
import { Database } from './database';

export type Priority = 'P0' | 'P1' | 'P2' | 'P3' | 'P4';

export interface LoadMonitorOptions {
  /** p99 de latence de la boucle d'événements au-delà duquel le service est saturé. */
  readonly eventLoopDelayThresholdMs: number;
  /** Requêtes en attente d'une connexion au-delà desquelles le pool est saturé. */
  readonly poolWaitingThreshold: number;
}

export const LOAD_MONITOR_OPTIONS = Symbol('LOAD_MONITOR_OPTIONS');

/**
 * Délestage par priorité : en saturation, on refuse d'abord le trafic le moins
 * prioritaire (503 + Retry-After) au lieu de ralentir tout le monde.
 *   niveau 1 : P3 (navigation boutique) et P4 (rapports, exports) refusés
 *   niveau 2 : tout sauf P0 (vente en caisse, paiements) refusé
 */
@Injectable()
export class LoadMonitor implements OnModuleDestroy {
  private readonly histogram: ELDHistogram;
  private readonly timer: NodeJS.Timeout;
  private eventLoopP99Ms = 0;

  constructor(
    private readonly database: Database,
    @Inject(LOAD_MONITOR_OPTIONS) private readonly options: LoadMonitorOptions,
  ) {
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
    this.timer = setInterval(() => {
      this.eventLoopP99Ms = this.histogram.percentile(99) / 1e6;
      this.histogram.reset();
    }, 1_000);
    this.timer.unref();
  }

  level(surface: Surface): 0 | 1 | 2 {
    const { eventLoopDelayThresholdMs: eld, poolWaitingThreshold: waiting } = this.options;
    const poolWaiting = this.database.waiting(surface);
    if (this.eventLoopP99Ms > 2 * eld || poolWaiting > 2 * waiting) return 2;
    if (this.eventLoopP99Ms > eld || poolWaiting > waiting) return 1;
    return 0;
  }

  shouldShed(priority: Priority, surface: Surface): boolean {
    if (priority === 'P0') return false;
    const level = this.level(surface);
    if (level === 2) return true;
    return level === 1 && (priority === 'P3' || priority === 'P4');
  }

  snapshot(): { eventLoopP99Ms: number } {
    return { eventLoopP99Ms: Math.round(this.eventLoopP99Ms * 10) / 10 };
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.histogram.disable();
  }
}
