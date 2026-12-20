// Только ошибки, созданные Core, могут нести готовый публичный ответ.
// Исключения поставщиков не читаем даже при наличии поля result.
const refusals=new WeakMap();
export class CoreRefusal extends Error {
  constructor(result,message) {
    super(message);
    refusals.set(this,result);
  }
  get result() {return refusals.get(this);}
}
export const refusalOf=error=>refusals.get(error);
