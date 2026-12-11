import { DatePipe, NgTemplateOutlet, PercentPipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NgxDatatableModule } from '@siemens/ngx-datatable';
import { format, isValid, parseISO, startOfYear } from 'date-fns';
import { Subject, distinctUntilChanged, firstValueFrom, switchMap } from 'rxjs';
import { GroupMember } from '../../../utils/ct-types';
import { ChurchtoolsService } from '../../services/churchtools.service';
import { SofaAnmeldungViewModel, SofaAnmeldungenComponent } from '../sofa-anmeldungen/sofa-anmeldungen.component';
import { SolaSelectorComponent } from '../sola-selector/sola-selector.component';
import { SolaTeilnehmerAnmeldungenComponent } from '../sola-teilnehmer-anmeldungen/sola-teilnehmer-anmeldungen.component';

export interface MemberUpdatePayload {
  member: GroupMember;
  updates: { fieldName: string; value: any }[];
}

interface FamilienlisteEintrag {
  vorname: string;
  nachname: string;
  geburtstag: string;
  familienzugehoerigkeit: string;
  wunsch: string;
  besonderheiten: string;
  anmeldebemerkung: string;
  status: string;
}

@Component({
  selector: 'app-anmeldungen',
  standalone: true,
  imports: [
    DatePipe,
    PercentPipe,
    NgTemplateOutlet,
    NgxDatatableModule,
    SofaAnmeldungenComponent,
    SolaSelectorComponent,
    SolaTeilnehmerAnmeldungenComponent,
  ],
  templateUrl: './anmeldungen.component.html',
  styleUrl: './anmeldungen.component.scss',
})
export class AnmeldungenComponent {
  private readonly churchToolsService = inject(ChurchtoolsService);

  readonly $jahre = toSignal(this.churchToolsService.getJahre());
  readonly $selectedWeek = signal<number | null>(null);
  readonly $updateProgress = signal<number>(0);
  readonly $errorIds = signal<number[]>([]);

  private readonly yearSelectedSubject = new Subject<number>();
  private readonly weekSelectedSubject = new Subject<number>();

  private readonly solawochen$ = this.yearSelectedSubject.pipe(
    distinctUntilChanged(),
    switchMap((groupId) => this.churchToolsService.getSolawochen(groupId)),
  );

  private readonly anmeldungen$ = this.weekSelectedSubject.pipe(
    distinctUntilChanged(),
    switchMap((groupId) => this.churchToolsService.getAnmeldungen(groupId)),
  );

  readonly $anmeldungen = signal<GroupMember[]>([]);
  readonly $solawochen = toSignal(this.solawochen$);
  readonly $csvOutput = signal<string>('');

  readonly $isSofaWeek = computed(() => {
    const solawoche = this.$solawochen()?.find(s => s.id === this.$selectedWeek());
    const name = String(solawoche?.name ?? '').trim().toLowerCase();
    return name.startsWith('sofa');
  });

  readonly $priceRefDate = computed<Date>(() => {
    const solawoche = this.$solawochen()?.find(s => s.id === this.$selectedWeek());
    const dateStr = solawoche?.information?.dateOfFoundation;
    return dateStr ? parseISO(String(dateStr)) : startOfYear(new Date());
  });

  readonly $displayData = signal<SofaAnmeldungViewModel[]>([]);

  constructor() {
    this.anmeldungen$.pipe(takeUntilDestroyed()).subscribe((data) => {
      this.$anmeldungen.set(data);
      this.$errorIds.set([]);
    });
  }

  onYearSelected(yearId: number) {
    this.$anmeldungen.set([]);
    this.yearSelectedSubject.next(yearId);
  }

  onWeekSelected(weekId: number) {
    this.$selectedWeek.set(weekId);
    this.weekSelectedSubject.next(weekId);
  }

  onSofaDataProcessed(anmeldungen: SofaAnmeldungViewModel[]) {
    this.$displayData.set(anmeldungen);
  }

  async performCentralUpdate(payloads: MemberUpdatePayload[]) {
    const groupId = this.$selectedWeek();
    if (!groupId || this.$updateProgress() > 0 || payloads.length === 0) return;

    try {
      this.$updateProgress.set(0.01);

      const groupFields = await firstValueFrom(
        this.churchToolsService.getGroupMemberFields(groupId)
      );

      for (const [index, item] of payloads.entries()) {
        try {
          // ChurchTools API erwartet für individuelle Felder die Feld-ID als Key
          const ctFieldsToUpdate: Record<string, any> = {};

          for (const u of item.updates) {
            const existingField = item.member.fields.find(f =>
              f.name === u.fieldName || f.name.toLowerCase() === u.fieldName.toLowerCase()
            );

            const familienpreisField = u.fieldName.toLowerCase() === 'familienpreis'
              ? groupFields.find(field =>
                  field.referenceName?.toLowerCase() === 'familienpreis' ||
                  field.name.toLowerCase() === 'familienpreis'
                )
              : undefined;

            const targetFieldId = familienpreisField?.id ?? existingField?.id;

            if (targetFieldId != null) {
              const normalizedExisting = existingField?.value == null ? '' : String(existingField.value).trim();
              const normalizedNew = u.value == null ? '' : String(u.value).trim();

              if (normalizedExisting === '' || Number(normalizedExisting) !== Number(normalizedNew)) {
                ctFieldsToUpdate[targetFieldId] = u.value;
              }
            } else {
              console.warn(`Feld '${u.fieldName}' wurde beim Teilnehmer nicht gefunden und übersprungen.`);
            }
          }

          if (Object.keys(ctFieldsToUpdate).length === 0) {
            this.$updateProgress.set((index + 1) / payloads.length);
            continue; // Keine echten Änderungen -> API-Call überspringen!
          }

          const updatedMember = await firstValueFrom(
            this.churchToolsService.updateGroupMember(groupId, item.member.personId, {
              fields: ctFieldsToUpdate as any
            })
          );

          // Das Original-Objekt im zentralen State aktualisieren,
          // da item.member nur ein flaches ViewModel (Klon) aus SofaAnmeldungen ist!
          const originalMember = this.$anmeldungen().find(m => m.id === item.member.id);
          if (originalMember) {
            originalMember.fields = updatedMember.fields;

            const sofaPriceField = originalMember.fields.find(f =>
              f.name.toLowerCase() === 'familienpreis'
            );

            const payloadUpdate = item.updates.find(u => u.fieldName.toLowerCase() === 'familienpreis');
            if (sofaPriceField && payloadUpdate) {
              sofaPriceField.value = payloadUpdate.value;
            }
          }
        } catch (err) {
          console.error(`Fehler ID ${item.member.id}`, err);
          this.$errorIds.update(ids =>
            ids.includes(item.member.id) ? ids : [...ids, item.member.id]
          );
        }

        this.$updateProgress.set((index + 1) / payloads.length);
        await new Promise(resolve => setTimeout(resolve, 100)); // Rate Limit
      }
      this.$anmeldungen.set([...this.$anmeldungen()]);
    } catch (err) {
      console.error("Globaler Fehler", err);
    } finally {
      setTimeout(() => this.$updateProgress.set(0), 500);
    }
  }

  private formatBirthday(value: unknown): string {
    if (value == null) return '';
    const date = parseISO(String(value));
    return isValid(date) ? format(date, 'dd.MM.yyyy') : String(value);
  }

  private getMemberFieldValue(member: GroupMember, matcher: RegExp): string {
    const field = member.fields.find(f => matcher.test(String(f.name)));
    return field ? String(field.value ?? '').trim() : '';
  }

  private parseFamilyMemberFieldGroups(member: GroupMember): Array<{ firstName: string; lastName: string; birthday: string }> {
    const groups: Record<string, { firstName?: string; lastName?: string; birthday?: string }> = {};

    for (const field of member.fields) {
      const fieldName = String(field.name ?? '').trim();
      const value = String(field.value ?? '').trim();
      let index: string | undefined;
      let label: string | undefined;

      const forwardMatch = fieldName.match(/Familienmitglied\s*(\d+).*?(Vorname|Nachname|Geburtstag|Geburtsdatum)/i);
      if (forwardMatch) {
        index = forwardMatch[1];
        label = forwardMatch[2];
      } else {
        const backwardMatch = fieldName.match(/^(Vorname|Nachname|Geburtstag|Geburtsdatum).*Familienmitglied\s*(\d+)/i);
        if (backwardMatch) {
          index = backwardMatch[2];
          label = backwardMatch[1];
        }
      }

      if (!index || !label) continue;
      const group = groups[index] ??= {};

      if (/Vorname/i.test(label)) group.firstName = value;
      else if (/Nachname/i.test(label)) group.lastName = value;
      else if (/Geburtstag|Geburtsdatum/i.test(label)) group.birthday = this.formatBirthday(value);
    }

    return Object.values(groups)
      .filter(item => item.firstName || item.lastName || item.birthday)
      .map(item => ({
        firstName: item.firstName ?? '',
        lastName: item.lastName ?? '',
        birthday: item.birthday ?? '',
      }));
  }

  private createCsvRows(): FamilienlisteEintrag[] {
    const rows: FamilienlisteEintrag[] = [];

    for (const member of this.$anmeldungen()) {
      const firstName = String(member.person.domainAttributes?.firstName ?? '');
      const lastName = String(member.person.domainAttributes?.lastName ?? '');
      const familyHead = `${firstName} ${lastName}`.trim();
      const birthday = this.formatBirthday(member.personFields?.birthday);
      const wish = this.getMemberFieldValue(member, /wunsch|wünsche|wunsch.*$/i);
      const special = this.getMemberFieldValue(member, /besondere|besonderheiten|special/i);
      const registrationComment = this.getMemberFieldValue(member, /anmeldebemerkung|bemerkung zur woche/i);
      const status = String(member.groupMemberStatus ?? '');

      rows.push({
        vorname: firstName,
        nachname: lastName,
        geburtstag: birthday,
        familienzugehoerigkeit: familyHead,
        wunsch: wish,
        besonderheiten: special,
        anmeldebemerkung: registrationComment,
        status,
      });

      for (const extra of this.parseFamilyMemberFieldGroups(member)) {
        rows.push({
          vorname: extra.firstName,
          nachname: extra.lastName,
          geburtstag: extra.birthday,
          familienzugehoerigkeit: familyHead,
          wunsch: wish,
          besonderheiten: special,
          anmeldebemerkung: registrationComment,
          status,
        });
      }
    }

    return rows;
  }

  private createCsvText(entries: FamilienlisteEintrag[]): string {
    const header = ['Vorname', 'Nachname', 'Geburtsdatum', 'Familienzugehörigkeit', 'Wunsch', 'Besonderheiten', 'Anmeldebemerkung', 'Status'];
    const escapeCell = (value: string) => `"${value.replace(/"/g, '""')}"`;

    return [
      header.join(';'),
      ...entries.map(entry => [
        escapeCell(entry.vorname),
        escapeCell(entry.nachname),
        escapeCell(entry.geburtstag),
        escapeCell(entry.familienzugehoerigkeit),
        escapeCell(entry.wunsch),
        escapeCell(entry.besonderheiten),
        escapeCell(entry.anmeldebemerkung),
        escapeCell(entry.status),
      ].join(';'))
    ].join('\n');
  }

  generateFamilienlisten() {
    const entries = this.createCsvRows();
    this.$csvOutput.set(this.createCsvText(entries));
  }
}