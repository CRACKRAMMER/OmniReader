import { defaultSchema } from 'rehype-sanitize';

export const MD_SANITIZE_SCHEMA = {
    ...defaultSchema,
    attributes: {
        ...defaultSchema.attributes,
        code: [...(defaultSchema.attributes?.code ?? []), ['className', /^language-[\w-]+$/]],
        span: [...(defaultSchema.attributes?.span ?? []), ['className', /^hljs-[\w-]+$/]],
    },
};
