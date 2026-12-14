import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Code,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  CONFIDENCE_OPTIONS,
  EMPTY_FORM,
  errorText,
  FIB_OPTIONS,
  formFrom,
  IMPACT_OPTIONS,
  optionFor,
  payloadFrom,
  type FormState,
  type Option,
} from './model';

/**
 * Issue panel: enter RICE and WSJF inputs; the resolver validates them, computes the scores with
 * @productops-mcp/core and stores them in the issue property that JQL can sort by.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- resolver payloads are plain JSON
type Json = any;

function Pick(props: {
  label: string;
  id: string;
  options: Option[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Box>
      <Label labelFor={props.id}>{props.label}</Label>
      <Select
        inputId={props.id}
        options={props.options}
        value={optionFor(props.options, props.value) ?? null}
        onChange={(o: Option | null) => props.onChange(o?.value ?? '')}
      />
    </Box>
  );
}

function Num(props: { label: string; id: string; value: string; onChange: (v: string) => void }) {
  return (
    <Box>
      <Label labelFor={props.id}>{props.label}</Label>
      <Textfield
        id={props.id}
        type="number"
        value={props.value}
        onChange={(e) => props.onChange(String(e.target.value ?? ''))}
      />
    </Box>
  );
}

function App() {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [scores, setScores] = useState<Json>(null);
  const [sortJql, setSortJql] = useState<Json>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    invoke('getScores').then((res: Json) => {
      if (res?.ok) {
        setScores(res.data.scores);
        setSortJql(res.data.sortJql);
        setForm(formFrom(res.data.scores));
      } else setError(errorText(res?.error));
      setLoading(false);
    });
  }, []);

  const set = (field: keyof FormState) => (v: string) => setForm((f) => ({ ...f, [field]: v }));

  const save = async () => {
    setSaving(true);
    setError(null);
    setSaved(null);
    const res = (await invoke('saveScores', payloadFrom(form))) as Json;
    if (res?.ok) {
      setScores(res.data.data.scores);
      setForm(formFrom(res.data.data.scores));
      setSaved(res.data.summary);
    } else setError(errorText(res?.error));
    setSaving(false);
  };

  if (loading) return <Spinner label="Loading scores" />;

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Text>RICE</Text>
        <Lozenge appearance={scores?.rice ? 'success' : 'default'}>
          {scores?.rice ? String(scores.rice.score) : 'not scored'}
        </Lozenge>
        <Text>WSJF</Text>
        <Lozenge appearance={scores?.wsjf ? 'success' : 'default'}>
          {scores?.wsjf ? String(scores.wsjf.score) : 'not scored'}
        </Lozenge>
      </Inline>

      {error ? (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}
      {saved ? (
        <SectionMessage appearance="success">
          <Text>{saved}</Text>
        </SectionMessage>
      ) : null}

      <Heading size="small">RICE = reach × impact × confidence / effort</Heading>
      <Inline space="space.100" shouldWrap>
        <Num label="Reach (per quarter)" id="reach" value={form.reach} onChange={set('reach')} />
        <Pick
          label="Impact"
          id="impact"
          options={IMPACT_OPTIONS}
          value={form.impact}
          onChange={set('impact')}
        />
        <Pick
          label="Confidence"
          id="confidence"
          options={CONFIDENCE_OPTIONS}
          value={form.confidence}
          onChange={set('confidence')}
        />
        <Num label="Effort (person-months)" id="effort" value={form.effort} onChange={set('effort')} />
      </Inline>

      <Heading size="small">WSJF = cost of delay / job size</Heading>
      <Inline space="space.100" shouldWrap>
        <Pick
          label="Business value"
          id="bv"
          options={FIB_OPTIONS}
          value={form.businessValue}
          onChange={set('businessValue')}
        />
        <Pick
          label="Time criticality"
          id="tc"
          options={FIB_OPTIONS}
          value={form.timeCriticality}
          onChange={set('timeCriticality')}
        />
        <Pick
          label="Risk reduction"
          id="rr"
          options={FIB_OPTIONS}
          value={form.riskReductionOpportunity}
          onChange={set('riskReductionOpportunity')}
        />
        <Pick label="Job size" id="js" options={FIB_OPTIONS} value={form.jobSize} onChange={set('jobSize')} />
      </Inline>

      <Inline space="space.100">
        <Button appearance="primary" isDisabled={saving} onClick={save}>
          {saving ? 'Saving…' : 'Save scores'}
        </Button>
      </Inline>

      {sortJql ? (
        <Stack space="space.050">
          <Text>Sort the backlog by score with JQL:</Text>
          <Code>{sortJql.RICE}</Code>
        </Stack>
      ) : null}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
