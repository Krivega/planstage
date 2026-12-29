import { label } from "./core-registry-contract.mjs";
import { clearList, list, verifyList, visibleRouting } from "./core-registry-list.mjs";
import { login, logout, status } from "./core-registry-login.mjs";
import { transfer } from "./core-registry-operations.mjs";
import { installPolicy, validPinInput } from "./core-registry-trust.mjs";

const failure = (code,status = "BLOCKED") => ({status,reasons:[{code}]});
const plain = input => input && Object.getPrototypeOf(input) === Object.prototype &&
  Reflect.ownKeys(input).every(key => Object.prototype.propertyIsEnumerable.call(input,key) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(input,key),"value"));

/**
 * @param {import("../kernel/registry-client-types.js").RegistryClientOptions} options
 * @returns {import("../kernel/registry-client-types.js").RegistryClient}
 */
export function createRegistryClient(options) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal,options.signal]) : controller.signal;
  const validRoute = visibleRouting(options);
  let context = validRoute ? {...options,signal} : {signal};
  // Внешняя проверка может ужесточить, но не заменить проверку протокола
  // при входе и status --check. Сам список всегда проходит её в readShared.
  const check = context.verifyList;
  if (check && check !== verifyList)
    context.verifyList = (bytes,profile,audience) =>
      verifyList(bytes,profile,audience) && check(bytes,profile,audience);
  function close() {
    if (!context) return;
    clearList(context);
    context = undefined;
    controller.abort();
  }
  signal.addEventListener("abort",close,{once:true});
  if (signal.aborted) close();

  async function run(work,listing = false) {
    const fail = (...args) => ({...failure(...args),...(listing && {partial:true})});
    if (!context) return fail("CLIENT_CLOSED");
    if (!validRoute) return fail("INVALID_REQUEST");
    try { return await work(context); }
    catch { return fail("CLIENT_UNAVAILABLE","UNKNOWN"); }
  }

  return Object.freeze({
    installPolicy:input => run(options => plain(input) && validPinInput(input,false)
      ? installPolicy(input,options) : failure("INVALID_REQUEST")),
    login:(input = {}) => run(options => label(options.profile) && plain(input) &&
      (!Reflect.ownKeys(input).length || validPinInput(input,true,options.profile))
      ? login(input,options) : failure("INVALID_REQUEST")),
    logout:(...args) => run(options => !args.length && label(options.profile) && options.transport
      ? logout(options) : failure("INVALID_REQUEST")),
    status:(input = {}) => run(options => label(options.profile) && plain(input) &&
      Reflect.ownKeys(input).every(key => key === "check" && typeof input.check === "boolean")
      ? status(input,options) : failure("INVALID_REQUEST")),
    list:input => run(options => list(input,options),true),
    preview:command => run(options => transfer("preview",command,options)),
    apply:approved => run(options => transfer("apply",approved,options)),
    operation:input => run(options => transfer("operation",input,options)),
    close,
  });
}
