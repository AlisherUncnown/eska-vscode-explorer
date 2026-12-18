import { For, Show } from "solid-js";
import type { RestrictionsState } from "../../src/role-restrictions-read.js";

type Props = {
  state: RestrictionsState | null;
  busy: boolean;
  t: (ru: string, en: string) => string;
  label: (name: string) => string;
  declaration: (name: string) => string;
  toggle: () => void;
};

export function RestrictionsDetail(props: Props) {
  const { t, label, declaration, toggle } = props;
  const details = () => props.state?.kind === "ready" ? props.state.details : undefined;
  const incomplete = () => <p class="muted">{t("Декларация показана не полностью.", "The declaration is not fully represented.")}</p>;
  const condition = (value: string | null) => value === null
    ? <p class="muted">{t("Текст условия не удалось прочитать.", "Condition text could not be read.")}</p>
    : <pre>{value}</pre>;
  return <section class="restrictions">
    <button type="button" class="restriction-toggle" aria-expanded={props.state ? "true" : "false"} aria-controls="role-restrictions"
      disabled={props.busy} onClick={toggle}>{t("Ограничения доступа", "Access restrictions")}</button>
    <div id="role-restrictions" hidden={!props.state}>
      <Show when={props.state}>
        <p class="muted">{t("Только чтение. Итоговый доступ не вычисляется.", "Read-only. Effective access is not calculated.")}</p>
        <Show when={details()} fallback={<p role="status">{props.state?.kind === "pending"
          ? t("Читаю ограничения…", "Reading restrictions…")
          : props.state?.kind === "unsupported" ? t("Просмотр недоступен для этой пары или профиля.", "Details are unavailable for this pair or profile.")
            : props.state?.kind === "stale" ? t("Выгрузка изменилась. Обнови данные роли.", "The export changed. Refresh the role to continue.")
              : t("Не удалось прочитать ограничения.", "Could not read the restrictions.")}</p>}>{value => <>
          <Show when={!value().rights.length}><p>{t("Для пары нет записей об ограничениях.", "No restriction declarations for this pair.")}</p></Show>
          <For each={value().rights}>{right =>
            <article>
              <h3>{label(right.name)}</h3>
              <p>{declaration(right.name)}</p>
              <Show when={!right.blocks.length}><p>{t("Нет записей условий.", "No condition blocks.")}</p></Show>
              <Show when={right.unmodeledXml}>{incomplete()}</Show>
              <For each={right.blocks}>{block =>
                <div class="restriction-block">
                  <p>{block.fields.length ? t("Поля: ", "Fields: ") + block.fields.join(", ") : t("Поля не перечислены.", "No fields listed.")}</p>
                  {condition(block.condition)}
                  <Show when={block.templateReference}>{ref => <p>{t("Шаблон: ", "Template: ")}{ref().name}{" · "}
                    {ref().provenance === "localDefinition" ? t("Объявлен в этой роли", "Declared in this role")
                      : ref().provenance === "noLocalDefinition" ? t("Нет объявления в этой роли", "Not declared in this role")
                        : t("Неоднозначное объявление в этой роли", "Ambiguous declaration in this role")}</p>}</Show>
                  <Show when={block.unmodeledXml}>{incomplete()}</Show>
                </div>}
              </For>
            </article>}
          </For>
          <Show when={value().templates.length}>
            <details><summary>{t("Шаблоны этой роли", "Templates in this role")} ({value().templates.length})</summary>
              <For each={value().templates}>{entry => <div class="restriction-block">
                <h3>{entry.name ?? t("Имя не прочитано", "Name could not be read")}</h3>
                {condition(entry.condition)}
                <Show when={entry.unmodeledXml}>{incomplete()}</Show>
              </div>}</For>
            </details>
          </Show>
        </>}</Show>
      </Show>
    </div>
  </section>;
}
