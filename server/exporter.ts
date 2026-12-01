import ExcelJS from 'exceljs';
import { classifyEmailType } from './enricher.ts';
import type { LeadItem } from './types.ts';

interface ColumnDef {
  header: string;
  width: number;
  align: 'left' | 'center';
  isLink?: boolean;
  value: (lead: LeadItem) => string | number;
}

export async function generateLeadsExcel(
  leads: LeadItem[],
  includeEnrichment?: boolean
): Promise<Buffer> {
  const hasEnrichment =
    includeEnrichment ??
    (leads.some((l) => l.emails && l.emails.length > 0) ||
      leads.some(
        (l) =>
          l.social_links &&
          (l.social_links.facebook || l.social_links.instagram || l.social_links.linkedin || l.social_links.whatsapp)
      ) ||
      leads.some((l) => Boolean(l.cms_tech)));

  const phoneCounts = new Map<string, number>();
  const emailCounts = new Map<string, number>();
  for (const l of leads) {
    const cleanP = (l.phone || '').replace(/\D/g, '');
    if (cleanP.length >= 7) {
      phoneCounts.set(cleanP, (phoneCounts.get(cleanP) || 0) + 1);
    }
    for (const e of l.emails || []) {
      const cleanE = e.trim().toLowerCase();
      if (cleanE) {
        emailCounts.set(cleanE, (emailCounts.get(cleanE) || 0) + 1);
      }
    }
  }

  const getSharedContactFlag = (l: LeadItem): string => {
    const cleanP = (l.phone || '').replace(/\D/g, '');
    if (cleanP.length >= 7 && (phoneCounts.get(cleanP) || 0) > 1) {
      return 'Yes — Shared Email/Phone';
    }
    for (const e of l.emails || []) {
      const cleanE = e.trim().toLowerCase();
      if (cleanE && (emailCounts.get(cleanE) || 0) > 1) {
        return 'Yes — Shared Email/Phone';
      }
    }
    return 'No';
  };

  const columns: ColumnDef[] = [
    { header: 'Business Name', width: 28, align: 'left', value: (l) => l.name },
    { header: 'Category', width: 22, align: 'left', value: (l) => l.category || '' },
    { header: 'Phone Number', width: 18, align: 'center', value: (l) => l.phone || '' },
  ];

  if (hasEnrichment) {
    columns.push(
      { header: 'Emails', width: 28, align: 'left', value: (l) => (l.emails || []).join('; ') },
      {
        header: 'Email Type',
        width: 18,
        align: 'center',
        value: (l) => l.email_type || (l.emails?.[0] ? classifyEmailType(l.emails[0], l.website_url) : ''),
      },
      {
        header: 'Email Verification Status',
        width: 24,
        align: 'center',
        value: (l) => l.email_verification_status || (l.emails?.length ? 'Syntax Valid' : ''),
      }
    );
  }

  columns.push(
    { header: 'Website Status', width: 16, align: 'center', value: (l) => l.website_status },
    { header: 'Website URL', width: 26, align: 'left', isLink: true, value: (l) => l.website_url || '' },
    { header: 'Rating', width: 10, align: 'center', value: (l) => (l.rating !== null ? l.rating : '') },
    { header: 'Reviews Count', width: 14, align: 'center', value: (l) => l.reviews_count },
    {
      header: 'Unclaimed Business',
      width: 18,
      align: 'center',
      value: (l) => (l.is_unclaimed_business ? 'Yes' : 'No'),
    },
    { header: 'Shared Contact Flag', width: 24, align: 'center', value: getSharedContactFlag },
    { header: 'Neighborhood', width: 18, align: 'left', value: (l) => l.neighborhood || '' },
    { header: 'Full Address', width: 36, align: 'left', value: (l) => l.address || '' }
  );

  if (hasEnrichment) {
    columns.push(
      { header: 'Facebook', width: 22, align: 'left', value: (l) => l.social_links?.facebook || '' },
      { header: 'Instagram', width: 22, align: 'left', value: (l) => l.social_links?.instagram || '' },
      { header: 'LinkedIn', width: 22, align: 'left', value: (l) => l.social_links?.linkedin || '' },
      { header: 'WhatsApp', width: 18, align: 'center', value: (l) => l.social_links?.whatsapp || '' },
      { header: 'CMS / Tech', width: 14, align: 'center', value: (l) => l.cms_tech || '' }
    );
  }

  columns.push(
    { header: 'Latitude', width: 12, align: 'center', value: (l) => (l.lat !== null ? l.lat : '') },
    { header: 'Longitude', width: 12, align: 'center', value: (l) => (l.lon !== null ? l.lon : '') },
    { header: 'Google Maps Link', width: 24, align: 'left', isLink: true, value: (l) => l.google_maps_url || '' },
    { header: 'Place ID', width: 28, align: 'left', value: (l) => l.place_id }
  );

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Verified Leads', {
    views: [{ state: 'frozen', ySplit: 1, showGridLines: true }],
  });

  ws.columns = columns.map((c) => ({ header: c.header, width: c.width }));

  const headerRow = ws.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF094CB2' } };
    cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    };
  });

  leads.forEach((lead, idx) => {
    const rowNum = idx + 2;
    const row = ws.getRow(rowNum);
    row.height = 20;
    const fillColor = rowNum % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';

    columns.forEach((col, colIdx) => {
      const cell = row.getCell(colIdx + 1);
      const val = col.value(lead);
      if (col.isLink && typeof val === 'string' && val.startsWith('http')) {
        cell.value = { text: val, hyperlink: val };
        cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF094CB2' }, underline: true };
      } else {
        cell.value = val;
        if (col.header === 'Unclaimed Business' && val === 'Yes') {
          cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFB45309' } };
        } else {
          cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF1E293B' } };
        }
      }
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillColor } };
      cell.alignment = { horizontal: col.align, vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    });
  });

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: leads.length + 1, column: columns.length },
  };

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function escapeCsvCell(val: unknown): string {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function generateLeadsCsv(leads: LeadItem[], includeEnrichment?: boolean): string {
  const hasEnrichment =
    includeEnrichment ??
    (leads.some((l) => l.emails && l.emails.length > 0) ||
      leads.some(
        (l) =>
          l.social_links &&
          (l.social_links.facebook || l.social_links.instagram || l.social_links.linkedin || l.social_links.whatsapp)
      ) ||
      leads.some((l) => Boolean(l.cms_tech)));

  const headers = ['place_id', 'name', 'category', 'phone', 'website_status', 'website_url'];
  if (hasEnrichment) {
    headers.push('facebook', 'instagram', 'linkedin', 'whatsapp', 'emails', 'email_type', 'email_verification_status', 'cms_tech');
  }
  headers.push(
    'rating',
    'reviews_count',
    'price_range',
    'is_unclaimed_business',
    'neighborhood',
    'address',
    'latitude',
    'longitude',
    'order_link',
    'google_maps_url',
    'source_query'
  );

  const lines = [headers.join(',')];
  for (const lead of leads) {
    const row: Array<string | number> = [
      lead.place_id,
      lead.name,
      lead.category || '',
      lead.phone || '',
      lead.website_status,
      lead.website_url || '',
    ];
    if (hasEnrichment) {
      row.push(
        lead.social_links?.facebook || '',
        lead.social_links?.instagram || '',
        lead.social_links?.linkedin || '',
        lead.social_links?.whatsapp || '',
        (lead.emails || []).join('; '),
        lead.email_type || (lead.emails?.[0] ? classifyEmailType(lead.emails[0], lead.website_url) : ''),
        lead.email_verification_status || (lead.emails?.length ? 'Syntax Valid' : ''),
        lead.cms_tech || ''
      );
    }
    row.push(
      lead.rating !== null ? lead.rating : '',
      lead.reviews_count,
      lead.price_range || '',
      lead.is_unclaimed_business ? 'Yes' : 'No',
      lead.neighborhood || '',
      lead.address || '',
      lead.lat !== null ? lead.lat : '',
      lead.lon !== null ? lead.lon : '',
      lead.order_link || '',
      lead.google_maps_url || '',
      lead.source_query || ''
    );
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}
