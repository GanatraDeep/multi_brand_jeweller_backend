import type { IntegrationInput } from './integration.schemas';

export interface Preset {
  key: string;
  name: string;
  description: string;
  /** What to fill in, and where to find it. */
  steps: string[];
  docsUrl?: string;
  config: Partial<IntegrationInput>;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

/** Starting points for common APIs. Everything stays editable after picking one. */
export const PRESETS: Preset[] = [
  {
    key: 'whatsapp-template',
    name: 'WhatsApp Cloud API: template message',
    description: 'Sends the catalogue PDF with an approved template. Works any time, also when the customer has not written to you.',
    steps: [
      'In Meta’s WhatsApp Manager, create a template with a Document header and two body variables, e.g. “Hi {{1}}, here is your {{2}} catalogue.”, and wait until it is approved.',
      'Fill in the phone number ID, a permanent access token and the template’s name and language.',
    ],
    docsUrl: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-media/',
    config: {
      name: 'WhatsApp',
      events: ['catalogue.send'],
      method: 'POST',
      url: 'https://graph.facebook.com/v26.0/{{vars.phone_number_id}}/messages',
      auth: { type: 'BEARER', token: '{{vars.access_token}}' },
      variables: [
        { name: 'phone_number_id', value: '', secret: false },
        { name: 'access_token', value: '', secret: true },
        { name: 'template_name', value: '', secret: false },
        { name: 'template_language', value: 'en', secret: false },
      ],
      bodyType: 'JSON',
      body: json({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '{{customer.phone}}',
        type: 'template',
        template: {
          name: '{{vars.template_name}}',
          language: { code: '{{vars.template_language}}' },
          components: [
            { type: 'header', parameters: [{ type: 'document', document: { link: '{{file.url}}', filename: '{{file.name}}' } }] },
            {
              type: 'body',
              parameters: [
                { type: 'text', text: '{{customer.name | oneline | default:"there"}}' },
                { type: 'text', text: '{{brand.name | oneline}}' },
              ],
            },
          ],
        },
      }),
    },
  },
  {
    key: 'whatsapp-document',
    name: 'WhatsApp Cloud API: free message',
    description:
      'Sends the catalogue PDF with your own words, no template. WhatsApp only allows it within 24 hours of the customer’s last message.',
    steps: ['Fill in the phone number ID and a permanent access token from your Meta app.'],
    docsUrl: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/document-messages',
    config: {
      name: 'WhatsApp (24-hour window)',
      events: ['catalogue.send'],
      method: 'POST',
      url: 'https://graph.facebook.com/v26.0/{{vars.phone_number_id}}/messages',
      auth: { type: 'BEARER', token: '{{vars.access_token}}' },
      variables: [
        { name: 'phone_number_id', value: '', secret: false },
        { name: 'access_token', value: '', secret: true },
      ],
      bodyType: 'JSON',
      body: json({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '{{customer.phone}}',
        type: 'document',
        document: {
          link: '{{file.url}}',
          filename: '{{file.name}}',
          caption: '{{catalogue.message | truncate:700}}\n{{catalogue.url}}',
        },
      }),
    },
  },
  {
    key: 'interakt',
    name: 'Interakt',
    description: 'WhatsApp template with the catalogue PDF through Interakt.',
    steps: [
      'Copy the API key from Interakt → Settings → Developer Settings.',
      'Use the code name of an approved template with a Document header and two body variables: customer name and brand.',
    ],
    docsUrl: 'https://www.interakt.shop/resource-center/how-to-send-whatsapp-templates-using-apis-webhooks/',
    config: {
      name: 'Interakt',
      events: ['catalogue.send'],
      method: 'POST',
      url: 'https://api.interakt.ai/v1/public/message/',
      headers: [{ name: 'Authorization', value: 'Basic {{vars.api_key}}' }],
      variables: [
        { name: 'api_key', value: '', secret: true },
        { name: 'template_name', value: '', secret: false },
        { name: 'template_language', value: 'en', secret: false },
      ],
      bodyType: 'JSON',
      body: json({
        countryCode: '+{{customer.countryCode}}',
        phoneNumber: '{{customer.phoneLocal}}',
        type: 'Template',
        template: {
          name: '{{vars.template_name}}',
          languageCode: '{{vars.template_language}}',
          headerValues: ['{{file.url}}'],
          fileName: '{{file.name}}',
          bodyValues: ['{{customer.name | oneline | default:"there"}}', '{{brand.name | oneline}}'],
        },
      }),
    },
  },
  {
    key: 'aisensy',
    name: 'AiSensy',
    description: 'Runs a live AiSensy API campaign with the catalogue PDF.',
    steps: [
      'Create an API campaign in AiSensy on a template with a document and two variables (customer name and brand), and set it live.',
      'Copy the API key from Manage → API Key. If your AiSensy page shows a different address, use that one.',
    ],
    docsUrl: 'https://aisensy.com/docs/api-docs/api-reference-docs/',
    config: {
      name: 'AiSensy',
      events: ['catalogue.send'],
      method: 'POST',
      url: 'https://backend.aisensy.com/campaign/t1/api',
      variables: [
        { name: 'api_key', value: '', secret: true },
        { name: 'campaign_name', value: '', secret: false },
      ],
      bodyType: 'JSON',
      body: json({
        apiKey: '{{vars.api_key}}',
        campaignName: '{{vars.campaign_name}}',
        destination: '+{{customer.phone}}',
        userName: '{{customer.name | oneline | default:"Customer"}}',
        media: { url: '{{file.url}}', filename: '{{file.name}}' },
        templateParams: ['{{customer.name | oneline | default:"there"}}', '{{brand.name | oneline}}'],
      }),
    },
  },
  {
    key: 'whatsapp-reminder',
    name: 'WhatsApp Cloud API: payment reminder',
    description: 'Sends payment reminders from the dues report, or on the reminder schedule, with an approved template. Works any time.',
    steps: [
      'In Meta’s WhatsApp Manager, create a Utility template with three body variables, e.g. “Hi {{1}}, {{2}} is due to {{3}} on your bills. Please pay at your earliest. Thank you!”, and wait until it is approved.',
      'Fill in the phone number ID, a permanent access token and the template’s name and language.',
    ],
    docsUrl: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/utility-templates/',
    config: {
      name: 'WhatsApp payment reminders',
      events: ['payment.reminder'],
      method: 'POST',
      url: 'https://graph.facebook.com/v26.0/{{vars.phone_number_id}}/messages',
      auth: { type: 'BEARER', token: '{{vars.access_token}}' },
      variables: [
        { name: 'phone_number_id', value: '', secret: false },
        { name: 'access_token', value: '', secret: true },
        { name: 'template_name', value: 'payment_reminder', secret: false },
        { name: 'language', value: 'en', secret: false },
      ],
      bodyType: 'JSON',
      body: json({
        messaging_product: 'whatsapp',
        to: '{{customer.phone}}',
        type: 'template',
        template: {
          name: '{{vars.template_name}}',
          language: { code: '{{vars.language}}' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: '{{customer.name | oneline | default:"there"}}' },
                { type: 'text', text: '₹{{reminder.due}}' },
                { type: 'text', text: '{{brand.name | oneline}}' },
              ],
            },
          ],
        },
      }),
    },
  },
  {
    key: 'webhook',
    name: 'Webhook (JSON)',
    description: 'Posts order data to any address: a CRM, Zapier, Make, n8n or your own server.',
    steps: ['Paste the address that should receive the data. Add a signing secret if the receiver checks one.'],
    config: {
      name: 'Webhook',
      events: ['order.created', 'order.status_changed'],
      method: 'POST',
      url: 'https://',
      bodyType: 'JSON',
      body: `{
  "event": "{{event.name}}",
  "time": "{{event.time}}",
  "brand": "{{brand.name}}",
  "customer": {
    "name": "{{customer.name}}",
    "phone": "{{customer.phone}}"
  },
  "order": {
    "number": "{{order.number}}",
    "status": "{{order.status}}",
    "total": {{order.total}},
    "due": {{order.due}},
    "items": [
      {{#each order.items join=","}}{ "sku": "{{sku}}", "name": "{{name}}", "quantity": {{quantity}}, "price": {{price}} }{{/each}}
    ]
  }
}`,
    },
  },
  {
    key: 'custom',
    name: 'Start from scratch',
    description: 'Any other API: choose the method, address, headers and payload yourself.',
    steps: [],
    config: { name: '', events: [], method: 'POST', url: 'https://', bodyType: 'JSON', body: '{\n  "event": "{{event.name}}"\n}' },
  },
];
