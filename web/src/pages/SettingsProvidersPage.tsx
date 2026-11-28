import { PageHeader } from '../components/PageHeader.js';

export const PROVIDERS_PAGE_PURPOSE =
    'A provider holds a key. An executor runs an agent and a model on a provider. Tasks run on your default executor unless they pick another.';

export function SettingsProvidersPage() {
    return <PageHeader eyebrow="Settings" title="Providers and executors" description={PROVIDERS_PAGE_PURPOSE} />;
}
