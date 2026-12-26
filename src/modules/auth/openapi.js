import { roles } from './credentials.js';

const uuid = { type: 'string', format: 'uuid' };
const name = { type: 'string', minLength: 1, maxLength: 120 };
const email = { type: 'string', format: 'email', maxLength: 254 };
const password = { type: 'string', format: 'password', writeOnly: true,
  minLength: 12, maxLength: 72, description: 'Maximum 72 UTF-8 bytes' };
const ref = key => ({ $ref: '#/components/schemas/' + key });
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const json = key => ({ 'application/json': { schema: ref(key) } });
const response = (description, key = 'Error') => ({ description, content: json(key) });
const requestBody = key => ({ required: true, content: json(key) });
const errors = {
  400: response('Invalid JSON or request fields'),
  429: response('Authentication rate limit reached'),
};

export const components = {
  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
  responses: { Forbidden: response('Authenticated role lacks permission') },
  schemas: {
    Register: object({ name, email, password }),
    Login: object({ email, password }),
    User: object({ id: uuid, name, email, role: { type: 'string', enum: roles },
      profile_id: { ...uuid, nullable: true } }),
    Session: object({ user: ref('User'), token: { type: 'string' } }),
    Identity: object({ user: ref('User'), profile: {
      type: 'object', nullable: true, description: 'Null for ADMIN. Fields vary by role.',
      required: ['id'], additionalProperties: false,
      properties: { id: uuid, name, latitude: { type: 'number' }, longitude: { type: 'number' },
        capacity: { type: 'integer' }, active_load: { type: 'integer' }, is_available: { type: 'boolean' } },
    } }),
    Error: object({ error: object({ code: { type: 'string' } }) }),
  },
};

export const authPaths = {
  '/api/auth/register': { post: {
    summary: 'Register a customer', requestBody: requestBody('Register'),
    responses: { ...errors, 201: response('Customer created', 'Session'), 409: response('Email in use') },
  } },
  '/api/auth/login': { post: {
    summary: 'Sign in with email and password', requestBody: requestBody('Login'),
    responses: { ...errors, 200: response('Signed in', 'Session'), 401: response('Invalid credentials') },
  } },
  '/api/auth/me': { get: {
    summary: 'Read current user and profile', security: [{ bearerAuth: [] }],
    responses: { 200: response('Current identity', 'Identity'), 401: response('Missing or invalid token') },
  } },
};
