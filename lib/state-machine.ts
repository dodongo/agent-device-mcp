type Tagged = { readonly kind: string };

export type StateOf<State extends Tagged, Kind extends State["kind"]> = Extract<
  State,
  { readonly kind: Kind }
>;

export type StateMachine<
  Ctx,
  State extends Tagged,
  Events extends { readonly [Kind in State["kind"]]: Readonly<Record<string, readonly unknown[]>> },
  Initial extends State["kind"],
  _Obligations extends
    | ["requires" | "forbids" | "release", State["kind"], State["kind"]]
    | ["progress", State["kind"], "bounded" | "deadline" | "wait" | "stream"] = never,
> = {
  readonly [Kind in State["kind"] | Initial]: Events[Kind] extends Readonly<
    Record<PropertyKey, never>
  >
    ? Readonly<Record<PropertyKey, never>>
    : {
        readonly [Event in keyof Events[Kind]]: Events[Kind][Event] extends readonly unknown[]
          ? number extends Events[Kind][Event]["length"]
            ? never
            : (ctx: Ctx, state: StateOf<State, Kind>, ...args: Events[Kind][Event]) => State
          : never;
      };
};
