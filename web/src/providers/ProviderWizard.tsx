import type { ModelProvider } from '@factory-ai/core/contract';
import { type ReactNode, useId, useState } from 'react';
import { ProviderMark } from '../components/ProviderMark.js';
import { ProviderCards } from './ProviderCards.js';
import { type ProviderConnectionDraft, ProviderConnectionPart } from './ProviderConnectionPart.js';
import { PROVIDER_META } from './providers.js';

/** The place's last step: its label, why it waits, and the line once nothing does. */
export interface WizardFinish {
    primary: string;
    reason: string | null;
    ready?: string;
    busy: boolean;
    busyLabel: string;
    onFinish: () => void;
}

/** The step list: the current item marked, a finished one a button back to it. */
function WizardSteps({
    labels,
    step,
    onStep,
}: {
    labels: readonly string[];
    step: number;
    onStep: (index: number) => void;
}) {
    return (
        <ol className="wizard-steps" aria-label="Provider setup steps">
            {labels.map((label, index) => {
                const done = index < step;
                const body = (
                    <>
                        <span className="num" aria-hidden="true">
                            {done ? '✓' : index + 1}
                        </span>
                        {label}
                    </>
                );
                return (
                    <li key={label} aria-current={index === step ? 'step' : undefined}>
                        {done ? (
                            <button type="button" className="wizard-step" onClick={() => onStep(index)}>
                                {body}
                            </button>
                        ) : (
                            <span className="wizard-step">{body}</span>
                        )}
                    </li>
                );
            })}
        </ol>
    );
}

/** The footer: why the primary waits, the place's leading button, Back, then Next or the finish. */
function WizardActions({
    hintId,
    hint,
    leading,
    back,
    label,
    waiting,
    onPrimary,
}: {
    hintId: string;
    hint: string | null;
    leading: ReactNode;
    back: ReactNode;
    label: string;
    waiting: boolean;
    onPrimary: () => void;
}) {
    return (
        <div className="wizard-actions action-row">
            <p className="wizard-hint" id={hintId}>
                {hint}
            </p>
            {leading}
            {back}
            <button
                type="button"
                className="primary"
                aria-disabled={waiting || undefined}
                aria-describedby={hintId}
                onClick={() => {
                    if (!waiting) onPrimary();
                }}
            >
                {label}
            </button>
        </div>
    );
}

/** The Connection step's head: the chosen provider, its sentence, and Change back to the cards. */
function ChosenProvider({ provider, onChange }: { provider: ModelProvider; onChange: () => void }) {
    const meta = PROVIDER_META[provider];
    return (
        <>
            <div className="wizard-choice">
                <ProviderMark provider={provider} decorative />
                <span className="name">{meta.label}</span>
                <button type="button" className="tertiary" aria-label="Change provider" onClick={onChange}>
                    Change
                </button>
            </div>
            <p className="picker-help">{meta.sub}</p>
        </>
    );
}

/**
 * Provider setup as three steps — Provider, Connection, then the executor — shared by Add provider and onboarding's
 * Connect a provider step. Only the current step renders; both drafts live in the caller's hooks, so stepping back
 * keeps every choice. The body has a fixed height, so the dialog never scrolls and never jumps between steps.
 */
export function ProviderWizard({
    connection,
    orgName,
    executorTitle,
    executor,
    leading,
    firstBack,
    showSteps,
    error,
    finish,
}: {
    connection: ProviderConnectionDraft;
    orgName: string;
    executorTitle: string;
    /** Step 3's fields: the executor card, and the dialog's toggle and default box. */
    executor: ReactNode;
    /** Cancel (dialog) or Skip for now (onboarding). */
    leading: ReactNode;
    /** Back on step 1: onboarding's link to Repositories, null in the dialog. */
    firstBack: ReactNode | null;
    /** The step list: the dialog draws it; onboarding's frame already shows its own stepper. */
    showSteps: boolean;
    error: string | null;
    finish: WizardFinish;
}) {
    const ids = useId();
    const [step, setStep] = useState(0);
    const last = step === 2;
    const reasons = [null, connection.reason, finish.reason];
    const reason = reasons[step] ?? null;
    const back =
        step === 0 ? (
            firstBack
        ) : (
            <button type="button" onClick={() => setStep(step - 1)}>
                Back
            </button>
        );
    const primary = finish.busy ? finish.busyLabel : finish.primary;
    return (
        <div>
            {showSteps ? (
                <WizardSteps labels={['Provider', 'Connection', executorTitle]} step={step} onStep={setStep} />
            ) : null}
            <div className="wizard-body">
                {step === 0 ? (
                    <ProviderCards
                        ids={ids}
                        choices={connection.choices.map((id) => ({ id, ...PROVIDER_META[id] }))}
                        value={connection.provider}
                        onChange={(id) => connection.choose(id as ModelProvider)}
                    />
                ) : null}
                {step === 1 ? (
                    <>
                        <ChosenProvider provider={connection.provider} onChange={() => setStep(0)} />
                        <ProviderConnectionPart draft={connection} orgName={orgName} />
                    </>
                ) : null}
                {last ? executor : null}
            </div>
            {error ? (
                <p className="status" role="alert">
                    {error}
                </p>
            ) : null}
            <WizardActions
                hintId={`${ids}-hint`}
                hint={reason ?? (last ? (finish.ready ?? null) : null)}
                leading={leading}
                back={back}
                label={last ? primary : 'Next'}
                waiting={finish.busy || reason !== null}
                onPrimary={last ? finish.onFinish : () => setStep(step + 1)}
            />
        </div>
    );
}
