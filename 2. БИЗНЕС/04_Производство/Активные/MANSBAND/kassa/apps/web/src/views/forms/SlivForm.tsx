import { DatePicker } from "../../components/DatePicker";
import { useState } from "react";
import { TrendingUp } from "lucide-react";
import { useStore } from "../../store";
import { Card, Field } from "../../components/ui";
import {
  ClientFields,
  CommentField,
  ConsultantFields,
  FormShell,
  SectionTitle,
  StageActions,
  useSaved,
  type ClientData,
  type ConsultantData,
} from "./common";
import { STORE_ADDRESS } from "../../data/mock";
import { Hint, useHints } from "../../lib/hints";

export function SlivForm({ onDone, onBack = onDone }: { onDone: () => void; onBack?: () => void }) {
  const { enabled: hintsOn } = useHints();
  const { activeStore, activeConsultant, addDeal, nextNumber } = useStore();
  const { saved, saving, runSave, toast } = useSaved();
  const [meta] = useState(() => ({ id: crypto.randomUUID(), number: nextNumber(), createdAt: new Date().toISOString() }));

  const [consultants, setConsultants] = useState<ConsultantData>({ consultant: activeConsultant, referredBy: "" });
  const [client, setClient] = useState<ClientData>({ name: "", phone: "", channel: "", purpose: "" });
  const [meetingDate, setMeetingDate] = useState("");
  const [comment, setComment] = useState("");
  const [stage, setStage] = useState("Провал");
  const stages = ["Встреча назначена", "Провал"];

  function handleMeetingDate(value: string) {
    setMeetingDate(value);
    if (value && stage === "Провал") setStage("Встреча назначена");
    if (!value && stage === "Встреча назначена") setStage("Провал");
  }

  // На «Провале» телефон и дата не нужны. «Встреча назначена» без них не сохраняется.
  const phoneRequired = stage === "Встреча назначена";
  const missingRequired = [
    phoneRequired && !meetingDate && "Дата встречи",
    phoneRequired && !client.contactDeclined && !client.phone && "Телефон",
    !comment.trim() && "Комментарий",
  ].filter(Boolean) as string[];
  const baseFilled = missingRequired.length === 0;

  function save(s: string) {
    void runSave(async () => {
      await addDeal({
        id: meta.id,
        number: meta.number,
        createdAt: meta.createdAt,
        funnel: "offline",
        kind: "sliv",
        consultant: consultants.consultant,
        referredBy: consultants.referredBy || undefined,
        clientName: client.contactDeclined ? client.name : client.name || "Клиент (слив)",
        clientPhone: client.phone,
        contactDeclined: client.contactDeclined,
        store: activeStore,
        storeAddress: STORE_ADDRESS[activeStore],
        meetingDate: meetingDate || undefined,
        items: [],
        payments: [],
        stage: s,
        comment,
        total: 0,
        paid: 0,
      });
    }, onDone);
  }

  return (
    <FormShell
      onBack={onBack}
      title="Слив"
      subtitle="Оффлайн"
      meta={meta}
      storeAddress={STORE_ADDRESS[activeStore]}
      missingRequired={missingRequired}
      footer={
        <StageActions
          stages={stages}
          stage={stage}
          onStageChange={setStage}
          onSave={save}
          saved={saved || saving}
          disabled={!baseFilled}
        />
      }
    >
      <Hint>
        «Провал» можно выбрать и с датой, и без неё. «Встреча назначена» требует даты встречи. Если клиент отказался оставить телефон, отметь «Отказался».
      </Hint>
      <Card>
        <SectionTitle>Консультант и клиент</SectionTitle>
        <ConsultantFields data={consultants} onChange={setConsultants} />
        <div className="mt-4">
          <ClientFields
            data={client}
            onChange={setClient}
            phoneRequired={phoneRequired}
            nameRequired={phoneRequired}
          />
        </div>
        <div className="mt-4 max-w-[220px]">
          <Field label="Дата встречи" hint="Нужна, если этап «Встреча назначена»">
            <DatePicker className="input" value={meetingDate} onChange={(value) => handleMeetingDate(value)} />
          </Field>
        </div>
        <div className="mt-4">
          <CommentField value={comment} onChange={setComment} required />
        </div>
      </Card>

      {hintsOn && <Card>
        <div className="flex items-center gap-3">
          <TrendingUp className="text-white" size={20} />
          <div>
            <div className="text-white font-semibold">Конверсия консультанта {consultants.consultant}</div>
            <div className="text-mute text-sm">
              Если клиент с телефоном купил в другом магазине, этот слив вычитается из знаменателя и конверсия растёт. Пока такой покупки нет, слив в конверсии остаётся.
            </div>
          </div>
        </div>
      </Card>}
      {toast}
    </FormShell>
  );
}
