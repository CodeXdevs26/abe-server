import { Query } from 'mongoose';

class QueryBuilder<T> {
  public queryModel: Query<T[], T>;
  public query: Record<string, any>;

  // Fields the service already constrained (owner, store, is_deleted, ...).
  // Query params must never be able to override them.
  private lockedFields: string[];

  constructor(queryModel: Query<T[], T>, query: Record<string, any>) {
    this.queryModel = queryModel;
    this.query = query;
    this.lockedFields = Object.keys(queryModel.getFilter() || {});
  }

  search(searchAbleFields: string[]) {
    const searchTerm = this?.query?.searchTerm;
    if (searchTerm) {
      this.queryModel = this.queryModel.find({
        $or: searchAbleFields.map((field: string) => ({
          [field]: {
            $regex: String(searchTerm).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
            $options: 'i',
          },
        })),
      });
    }
    return this;
  }

  filter() {
    const queryObject = { ...this.query };
    const excludeFields = [
      'searchTerm',
      'sort',
      'limit',
      'page',
      'fields',
      'skip',
      'daysBefore',
      'populatedFields',
    ];
    excludeFields.forEach(field => delete queryObject[field]);
    this.lockedFields.forEach(field => delete queryObject[field]);
    // Security: block NoSQL operator injection (e.g. ?field[$ne]=x, $where) from query params
    Object.keys(queryObject).forEach(key => {
      const value = queryObject[key];
      if (key.startsWith('$') || (value !== null && typeof value === 'object')) {
        delete queryObject[key];
      }
    });

    this.queryModel = this.queryModel.find(queryObject);
    return this;
  }

  sort() {
    let sort = '-createdAt';
    if (this?.query?.sort) {
      sort = this?.query?.sort as string;
    }
    this.queryModel = this.queryModel.sort(sort);
    return this;
  }

  paginate() {
    const limit = Math.max(1, Math.floor(Number(this?.query?.limit)) || 10);
    const page = Math.max(1, Math.floor(Number(this?.query?.page)) || 1);
    const skip = (page - 1) * limit;

    this.queryModel = this.queryModel.skip(skip).limit(limit);
    return this;
  }

  selectFields() {
    const fields =
      (this?.query?.fields as string)?.split(',')?.join(' ') || '-__v';
    this.queryModel = this.queryModel.select(fields);

    return this;
  }

  async countTotal() {
    const totalQueries = this.queryModel.getFilter();
    const total = await this.queryModel.model.countDocuments(totalQueries);

    return {
      total,
    };
  }
}

export default QueryBuilder;
