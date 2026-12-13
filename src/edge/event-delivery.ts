/** Private operator outcome. Only an executor that can prove it never
 * entered the application may return not_invoked. A rejected promise is
 * still an attempted handler. Never forward the tenant's return value. */
export type EventDelivery = void | "not_invoked";
