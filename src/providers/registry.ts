import type { OblpV1Provider } from './oblp/oblpProvider.ts';

export class ProviderRegistry {
    /** Last configuration transaction observed by this tab. */
    revision: string | null = null;

    private readonly providers = new Map<string, OblpV1Provider>();
    private activeSyncSourceId: string | null = null;

    register(provider: OblpV1Provider): void {
        const existing = this.providers.get(provider.sourceId);
        if (existing && existing !== provider) {
            existing.dispose();
        }
        this.providers.set(provider.sourceId, provider);
    }

    unregister(sourceId: string): void {
        const existing = this.providers.get(sourceId);
        if (existing) {
            existing.dispose();
            this.providers.delete(sourceId);
        }
        if (this.activeSyncSourceId === sourceId) {
            this.activeSyncSourceId = null;
        }
    }

    get(sourceId: string): OblpV1Provider | undefined {
        return this.providers.get(sourceId);
    }

    listAll(): OblpV1Provider[] {
        return Array.from(this.providers.values());
    }

    listActive(): OblpV1Provider[] {
        return this.listAll().filter(p => p.isAuthenticated());
    }

    setActiveSyncSourceId(sourceId: string | null): void {
        this.activeSyncSourceId = sourceId;
    }

    getActiveSyncSourceId(): string | null {
        return this.activeSyncSourceId;
    }

    getActiveSyncProvider(): OblpV1Provider | undefined {
        if (!this.activeSyncSourceId) return undefined;
        const p = this.providers.get(this.activeSyncSourceId);
        if (!p || !p.isAuthenticated() || !p.hasCapability('sync.state')) {
            return undefined;
        }
        return p;
    }

    getWritableProviders(): OblpV1Provider[] {
        return this.listActive().filter(
            p =>
                p.hasCapability('catalog.write.private') ||
                p.hasCapability('catalog.write.public'),
        );
    }

    getProxyFetchProvider(): OblpV1Provider | undefined {
        const activeSync = this.getActiveSyncProvider();
        if (activeSync?.hasCapability('proxy.fetch')) {
            return activeSync;
        }
        return this.listActive().find(p => p.hasCapability('proxy.fetch'));
    }

    clearAll(): void {
        for (const provider of this.providers.values()) {
            provider.dispose();
        }
        this.providers.clear();
        this.activeSyncSourceId = null;
    }
}

export const providerRegistry = new ProviderRegistry();
